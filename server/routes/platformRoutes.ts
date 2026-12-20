import { Router, type Request, type Response } from 'express';
import { getFullClientState, platformRepo } from '../db';
import {
  canApproveRequest,
  hasSensitivePermission,
  validatePasswordStrength,
} from '../../src/engine/platformRbacLogic';
import type { OperatorContextSummary, SensitivePermission } from '../../src/types/omni';

export interface PlatformRequest extends Request {
  operatorContext?: OperatorContextSummary;
  bearerToken?: string;
}

const loginIpAttempts = new Map<string, { count: number; resetAt: number }>();

function checkIpLoginRateLimit(ip: string): boolean {
  const now = Date.now();
  const key = ip || 'unknown';
  const entry = loginIpAttempts.get(key);
  if (!entry || entry.resetAt <= now) {
    loginIpAttempts.set(key, { count: 1, resetAt: now + 10 * 60_000 });
    return true;
  }
  if (entry.count >= 25) return false;
  entry.count += 1;
  return true;
}

function getCtx(req: Request): OperatorContextSummary {
  const pReq = req as PlatformRequest;
  return (
    pReq.operatorContext ??
    platformRepo.resolveOperatorContext({
      bearerToken: pReq.bearerToken,
      requestedWorkspaceId: req.header('X-Workspace-Id') || 'ws-default',
    })
  );
}

function requireAdminOrOwner(ctx: OperatorContextSummary, res: Response): boolean {
  if (ctx.user.isPlatformOwner || ctx.activeRoleSlug === 'owner' || ctx.activeRoleSlug === 'admin') {
    return true;
  }
  platformRepo.appendRbacAuditEvent({
    workspaceId: ctx.activeWorkspaceId,
    actorUserId: ctx.user.id,
    actorEmail: ctx.user.email,
    actorRole: ctx.activeRoleSlug,
    action: 'platform.admin_check',
    targetType: 'platform',
    targetId: ctx.activeWorkspaceId,
    decision: 'deny',
    details: { reason: 'Requires Owner or Admin role' },
  });
  res.status(403).json({ error: 'هذا الإجراء متاح فقط للمالك أو المدير العام.' });
  return false;
}

export function createPlatformRouter(): Router {
  const router = Router();

  // API-103: Auth Context
  router.get('/auth/me', (req, res) => {
    const ctx = getCtx(req);
    res.json({
      operatorContext: ctx,
      ownerHasPassword: platformRepo.ownerHasPasswordSet(),
      workspaces: platformRepo.listWorkspaces(true),
    });
  });

  // API-104: Setup or update Owner password
  router.post('/auth/setup-owner', (req, res) => {
    const ctx = getCtx(req);
    if (!ctx.user.isPlatformOwner && ctx.activeRoleSlug !== 'owner') {
      return res.status(403).json({ error: 'إعداد كلمة مرور المالك مقتصر على المالك فقط.' });
    }
    const { password } = (req.body || {}) as { password?: string };
    const check = validatePasswordStrength(password || '');
    if (!check.valid) {
      return res.status(400).json({ error: check.reason });
    }
    platformRepo.ensureOwnerHasPassword(password!);
    platformRepo.appendRbacAuditEvent({
      workspaceId: ctx.activeWorkspaceId,
      actorUserId: ctx.user.id,
      actorEmail: ctx.user.email,
      actorRole: ctx.activeRoleSlug,
      action: 'auth.owner_password_set',
      targetType: 'user',
      targetId: 'usr-owner-local',
      decision: 'allow',
    });
    return res.json({ ok: true, ownerHasPassword: true, state: getFullClientState(ctx) });
  });

  // API-105: Login (supports testing user sessions even while authRequired=false)
  router.post('/auth/login', (req, res) => {
    const ip = req.ip || req.socket.remoteAddress || 'local';
    if (!checkIpLoginRateLimit(ip)) {
      return res.status(429).json({ error: 'تم تجاوز الحد المسموح لمحاولات الدخول. انتظر بضع دقائق.' });
    }
    try {
      const { email, password, totpCode, workspaceId } = (req.body || {}) as {
        email?: string;
        password?: string;
        totpCode?: string;
        workspaceId?: string;
      };
      if (!email?.trim() || !password) {
        return res.status(400).json({ error: 'البريد الإلكتروني وكلمة المرور مطلوبان.' });
      }
      const result = platformRepo.authenticateCredentials({
        email,
        password,
        totpCode,
        ipAddress: ip,
        userAgent: req.header('User-Agent') || '',
        preferredWorkspaceId: workspaceId || req.header('X-Workspace-Id') || 'ws-default',
      });
      const nextCtx = platformRepo.resolveOperatorContext({
        bearerToken: result.token,
        requestedWorkspaceId: result.activeWorkspaceId,
      });
      platformRepo.appendRbacAuditEvent({
        workspaceId: nextCtx.activeWorkspaceId,
        actorUserId: result.user.id,
        actorEmail: result.user.email,
        actorRole: nextCtx.activeRoleSlug,
        action: 'auth.login',
        targetType: 'session',
        targetId: result.sessionId,
        decision: 'allow',
        details: { ip },
      });
      return res.json({
        token: result.token,
        user: result.user,
        activeWorkspaceId: nextCtx.activeWorkspaceId,
        operatorContext: nextCtx,
      });
    } catch (err) {
      return res.status(401).json({ error: err instanceof Error ? err.message : 'فشل تسجيل الدخول.' });
    }
  });

  // API-106: Logout
  router.post('/auth/logout', (req, res) => {
    const pReq = req as PlatformRequest;
    const ctx = getCtx(req);
    if (pReq.bearerToken) {
      platformRepo.revokeSessionByToken(pReq.bearerToken);
      platformRepo.appendRbacAuditEvent({
        workspaceId: ctx.activeWorkspaceId,
        actorUserId: ctx.user.id,
        actorEmail: ctx.user.email,
        actorRole: ctx.activeRoleSlug,
        action: 'auth.logout',
        targetType: 'session',
        targetId: ctx.user.id,
        decision: 'info',
      });
    }
    const fallbackCtx = platformRepo.resolveOperatorContext({ requestedWorkspaceId: ctx.activeWorkspaceId });
    return res.json({ ok: true, operatorContext: fallbackCtx });
  });

  // API-107: Toggle requirePlatformAuth
  router.post('/auth/toggle-require', (req, res) => {
    const ctx = getCtx(req);
    if (!ctx.user.isPlatformOwner && ctx.activeRoleSlug !== 'owner') {
      return res.status(403).json({ error: 'تفعيل أو إيقاف بوابة الدخول مقتصر على المالك فقط.' });
    }
    const { enabled, ownerPassword } = (req.body || {}) as { enabled?: boolean; ownerPassword?: string };
    const nextEnabled = Boolean(enabled);
    if (nextEnabled && !platformRepo.ownerHasPasswordSet()) {
      if (!ownerPassword) {
        return res.status(400).json({ error: 'يرجى تعيين كلمة مرور للمالك قبل تفعيل قفل تسجيل الدخول.' });
      }
      const check = validatePasswordStrength(ownerPassword);
      if (!check.valid) return res.status(400).json({ error: check.reason });
      platformRepo.ensureOwnerHasPassword(ownerPassword);
    }
    platformRepo.setPlatformAuthRequired(nextEnabled);
    platformRepo.appendRbacAuditEvent({
      workspaceId: ctx.activeWorkspaceId,
      actorUserId: ctx.user.id,
      actorEmail: ctx.user.email,
      actorRole: ctx.activeRoleSlug,
      action: 'auth.toggle_require',
      targetType: 'setting',
      targetId: 'requirePlatformAuth',
      decision: 'allow',
      details: { enabled: nextEnabled },
    });
    const updatedCtx = platformRepo.resolveOperatorContext({
      bearerToken: (req as PlatformRequest).bearerToken,
      requestedWorkspaceId: ctx.activeWorkspaceId,
    });
    return res.json({ authRequired: nextEnabled, operatorContext: updatedCtx, state: getFullClientState(updatedCtx) });
  });

  // API-108..110: TOTP 2FA setup / verify / disable
  router.post('/auth/totp/setup', (req, res) => {
    const ctx = getCtx(req);
    const setup = platformRepo.setupUserTotp(ctx.user.id);
    return res.json(setup);
  });

  router.post('/auth/totp/verify', (req, res) => {
    try {
      const ctx = getCtx(req);
      const { code } = (req.body || {}) as { code?: string };
      platformRepo.verifyAndEnableUserTotp(ctx.user.id, code || '');
      platformRepo.appendRbacAuditEvent({
        workspaceId: ctx.activeWorkspaceId,
        actorUserId: ctx.user.id,
        actorEmail: ctx.user.email,
        actorRole: ctx.activeRoleSlug,
        action: 'auth.totp_enabled',
        targetType: 'user',
        targetId: ctx.user.id,
        decision: 'allow',
      });
      return res.json({ ok: true, state: getFullClientState(ctx) });
    } catch (err) {
      return res.status(400).json({ error: err instanceof Error ? err.message : 'تعذر تفعيل المصادقة الثنائية.' });
    }
  });

  router.post('/auth/totp/disable', (req, res) => {
    const ctx = getCtx(req);
    platformRepo.disableUserTotp(ctx.user.id);
    platformRepo.appendRbacAuditEvent({
      workspaceId: ctx.activeWorkspaceId,
      actorUserId: ctx.user.id,
      actorEmail: ctx.user.email,
      actorRole: ctx.activeRoleSlug,
      action: 'auth.totp_disabled',
      targetType: 'user',
      targetId: ctx.user.id,
      decision: 'allow',
    });
    return res.json({ ok: true, state: getFullClientState(ctx) });
  });

  // API-111..114: Workspaces CRUD
  router.get('/workspaces', (_req, res) => {
    res.json({ workspaces: platformRepo.listWorkspaces(true) });
  });

  router.post('/workspaces', (req, res) => {
    const ctx = getCtx(req);
    if (!requireAdminOrOwner(ctx, res)) return;
    try {
      const { name, description, timezone, currency } = (req.body || {}) as {
        name?: string;
        description?: string;
        timezone?: string;
        currency?: string;
      };
      const workspace = platformRepo.createWorkspace({
        name: name || '',
        description,
        timezone,
        currency,
        ownerUserId: ctx.user.id,
      });
      platformRepo.appendRbacAuditEvent({
        workspaceId: workspace.id,
        actorUserId: ctx.user.id,
        actorEmail: ctx.user.email,
        actorRole: ctx.activeRoleSlug,
        action: 'workspace.create',
        targetType: 'workspace',
        targetId: workspace.id,
        decision: 'allow',
        details: { name: workspace.name },
      });
      res.json({ workspace, workspaces: platformRepo.listWorkspaces(true), state: getFullClientState(ctx) });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'تعذر إنشاء مساحة العمل.' });
    }
  });

  router.patch('/workspaces/:id', (req, res) => {
    const ctx = getCtx(req);
    if (!requireAdminOrOwner(ctx, res)) return;
    try {
      const workspace = platformRepo.updateWorkspace(req.params.id, req.body || {});
      platformRepo.appendRbacAuditEvent({
        workspaceId: workspace.id,
        actorUserId: ctx.user.id,
        actorEmail: ctx.user.email,
        actorRole: ctx.activeRoleSlug,
        action: 'workspace.update',
        targetType: 'workspace',
        targetId: workspace.id,
        decision: 'allow',
      });
      res.json({ workspace, workspaces: platformRepo.listWorkspaces(true), state: getFullClientState(ctx) });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'تعذر تحديث مساحة العمل.' });
    }
  });

  router.delete('/workspaces/:id', (req, res) => {
    const ctx = getCtx(req);
    if (!requireAdminOrOwner(ctx, res)) return;
    try {
      platformRepo.deleteWorkspaceIfEmpty(req.params.id);
      platformRepo.appendRbacAuditEvent({
        workspaceId: ctx.activeWorkspaceId,
        actorUserId: ctx.user.id,
        actorEmail: ctx.user.email,
        actorRole: ctx.activeRoleSlug,
        action: 'workspace.delete',
        targetType: 'workspace',
        targetId: req.params.id,
        decision: 'allow',
      });
      res.json({ workspaces: platformRepo.listWorkspaces(true), state: getFullClientState(ctx) });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'تعذر حذف مساحة العمل.' });
    }
  });

  // API-115: Platform Overview (Users, Members, Roles, Invitations, Sessions, Approvals, Audit)
  router.get('/overview', (req, res) => {
    const ctx = getCtx(req);
    const pReq = req as PlatformRequest;
    const wsId = ctx.activeWorkspaceId;
    res.json({
      workspaceId: wsId,
      ownerHasPassword: platformRepo.ownerHasPasswordSet(),
      workspaces: platformRepo.listWorkspaces(true),
      roles: platformRepo.listRoles(wsId),
      members: platformRepo.listWorkspaceMembers(wsId),
      users: platformRepo.listPlatformUsers(),
      invitations: platformRepo.listInvitations(wsId),
      sessions: platformRepo.listSessions(pReq.bearerToken),
      approvalRequests: platformRepo.listApprovalRequests(wsId),
      auditEvents: platformRepo.listRbacAuditEvents(wsId, 120),
    });
  });

  // API-116..117: Members & Scope Assignments
  router.post('/members', (req, res) => {
    const ctx = getCtx(req);
    if (!requireAdminOrOwner(ctx, res)) return;
    try {
      const { email, displayName, password, roleId, scopedAccountIds, scopedFolderIds, expiresAt } = (req.body ||
        {}) as {
        email?: string;
        displayName?: string;
        password?: string;
        roleId?: string;
        scopedAccountIds?: string[];
        scopedFolderIds?: number[];
        expiresAt?: string | null;
      };
      const passCheck = validatePasswordStrength(password || '');
      if (!passCheck.valid) return res.status(400).json({ error: passCheck.reason });
      const member = platformRepo.createUserWithMembership(ctx.activeWorkspaceId, {
        email: email || '',
        displayName: displayName || '',
        password: password!,
        roleId: roleId || '',
        scopedAccountIds,
        scopedFolderIds,
        expiresAt,
      });
      platformRepo.appendRbacAuditEvent({
        workspaceId: ctx.activeWorkspaceId,
        actorUserId: ctx.user.id,
        actorEmail: ctx.user.email,
        actorRole: ctx.activeRoleSlug,
        action: 'member.create',
        targetType: 'member',
        targetId: member.id,
        decision: 'allow',
        details: { email: member.email, roleSlug: member.roleSlug },
      });
      res.json({ member, members: platformRepo.listWorkspaceMembers(ctx.activeWorkspaceId) });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'تعذر إضافة المشغّل.' });
    }
  });

  router.patch('/members/:id', (req, res) => {
    const ctx = getCtx(req);
    if (!requireAdminOrOwner(ctx, res)) return;
    try {
      const member = platformRepo.updateMembership(ctx.activeWorkspaceId, req.params.id, req.body || {});
      platformRepo.appendRbacAuditEvent({
        workspaceId: ctx.activeWorkspaceId,
        actorUserId: ctx.user.id,
        actorEmail: ctx.user.email,
        actorRole: ctx.activeRoleSlug,
        action: 'member.update',
        targetType: 'member',
        targetId: member.id,
        decision: 'allow',
        details: { roleSlug: member.roleSlug, isActive: member.isActive, expiresAt: member.expiresAt },
      });
      res.json({ member, members: platformRepo.listWorkspaceMembers(ctx.activeWorkspaceId) });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'تعذر تحديث صلاحيات العضو.' });
    }
  });

  // API-118..120: Invitations
  router.post('/invitations', (req, res) => {
    const ctx = getCtx(req);
    if (!requireAdminOrOwner(ctx, res)) return;
    try {
      const { email, roleId, scopedAccountIds, scopedFolderIds, expiresInHours } = (req.body || {}) as {
        email?: string;
        roleId?: string;
        scopedAccountIds?: string[];
        scopedFolderIds?: number[];
        expiresInHours?: number;
      };
      const result = platformRepo.createInvitation(ctx.activeWorkspaceId, {
        email: email || '',
        roleId: roleId || '',
        scopedAccountIds,
        scopedFolderIds,
        expiresInHours,
        invitedByUserId: ctx.user.id,
        invitedByName: ctx.user.displayName,
      });
      platformRepo.appendRbacAuditEvent({
        workspaceId: ctx.activeWorkspaceId,
        actorUserId: ctx.user.id,
        actorEmail: ctx.user.email,
        actorRole: ctx.activeRoleSlug,
        action: 'invitation.create',
        targetType: 'invitation',
        targetId: result.invitation.id,
        decision: 'allow',
        details: { email: result.invitation.email },
      });
      res.json({ ...result, invitations: platformRepo.listInvitations(ctx.activeWorkspaceId) });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'تعذر إنشاء الدعوة.' });
    }
  });

  router.post('/invitations/:id/revoke', (req, res) => {
    const ctx = getCtx(req);
    if (!requireAdminOrOwner(ctx, res)) return;
    platformRepo.revokeInvitation(ctx.activeWorkspaceId, req.params.id);
    platformRepo.appendRbacAuditEvent({
      workspaceId: ctx.activeWorkspaceId,
      actorUserId: ctx.user.id,
      actorEmail: ctx.user.email,
      actorRole: ctx.activeRoleSlug,
      action: 'invitation.revoke',
      targetType: 'invitation',
      targetId: req.params.id,
      decision: 'allow',
    });
    res.json({ invitations: platformRepo.listInvitations(ctx.activeWorkspaceId) });
  });

  router.post('/invitations/accept', (req, res) => {
    try {
      const { inviteToken, displayName, password } = (req.body || {}) as {
        inviteToken?: string;
        displayName?: string;
        password?: string;
      };
      const check = validatePasswordStrength(password || '');
      if (!check.valid) return res.status(400).json({ error: check.reason });
      const accepted = platformRepo.acceptInvitation({
        inviteToken: inviteToken || '',
        displayName: displayName || '',
        password: password!,
      });
      platformRepo.appendRbacAuditEvent({
        workspaceId: accepted.workspaceId,
        actorUserId: accepted.user.id,
        actorEmail: accepted.user.email,
        actorRole: 'invited',
        action: 'invitation.accept',
        targetType: 'user',
        targetId: accepted.user.id,
        decision: 'allow',
      });
      return res.json(accepted);
    } catch (err) {
      return res.status(400).json({ error: err instanceof Error ? err.message : 'تعذر قبول الدعوة.' });
    }
  });

  // API-121..122: Roles CRUD
  router.post('/roles', (req, res) => {
    const ctx = getCtx(req);
    if (!requireAdminOrOwner(ctx, res)) return;
    try {
      const role = platformRepo.upsertCustomRole(ctx.activeWorkspaceId, req.body || {});
      platformRepo.appendRbacAuditEvent({
        workspaceId: ctx.activeWorkspaceId,
        actorUserId: ctx.user.id,
        actorEmail: ctx.user.email,
        actorRole: ctx.activeRoleSlug,
        action: 'role.upsert',
        targetType: 'role',
        targetId: role.id,
        decision: 'allow',
        details: { slug: role.slug, sensitiveCount: role.sensitivePermissions.length },
      });
      res.json({ role, roles: platformRepo.listRoles(ctx.activeWorkspaceId) });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'تعذر حفظ الدور.' });
    }
  });

  router.delete('/roles/:id', (req, res) => {
    const ctx = getCtx(req);
    if (!requireAdminOrOwner(ctx, res)) return;
    try {
      platformRepo.deleteCustomRole(ctx.activeWorkspaceId, req.params.id);
      platformRepo.appendRbacAuditEvent({
        workspaceId: ctx.activeWorkspaceId,
        actorUserId: ctx.user.id,
        actorEmail: ctx.user.email,
        actorRole: ctx.activeRoleSlug,
        action: 'role.delete',
        targetType: 'role',
        targetId: req.params.id,
        decision: 'allow',
      });
      res.json({ roles: platformRepo.listRoles(ctx.activeWorkspaceId) });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'تعذر حذف الدور.' });
    }
  });

  // API-123: Revoke Session
  router.post('/sessions/:id/revoke', (req, res) => {
    const ctx = getCtx(req);
    if (!requireAdminOrOwner(ctx, res)) return;
    platformRepo.revokeSession(req.params.id);
    platformRepo.appendRbacAuditEvent({
      workspaceId: ctx.activeWorkspaceId,
      actorUserId: ctx.user.id,
      actorEmail: ctx.user.email,
      actorRole: ctx.activeRoleSlug,
      action: 'session.revoke',
      targetType: 'session',
      targetId: req.params.id,
      decision: 'allow',
    });
    res.json({ sessions: platformRepo.listSessions((req as PlatformRequest).bearerToken) });
  });

  // API-124..125: Approval Requests Queue
  router.post('/approvals', (req, res) => {
    try {
      const ctx = getCtx(req);
      const { actionType, targetResourceId, targetSummary, reason } = (req.body || {}) as {
        actionType?: SensitivePermission;
        targetResourceId?: string;
        targetSummary?: string;
        reason?: string;
      };
      if (!actionType || !targetResourceId?.trim()) {
        return res.status(400).json({ error: 'نوع الإجراء الحساس والمعرف الهدف مطلوبان.' });
      }
      const approval = platformRepo.createApprovalRequest(ctx.activeWorkspaceId, {
        actionType,
        targetResourceId: targetResourceId.trim(),
        targetSummary: targetSummary?.trim() || `${actionType} · ${targetResourceId}`,
        requestedByUserId: ctx.user.id,
        requestedByName: ctx.user.displayName,
        reason: reason || 'طلب تنفيذ إجراء حساس وفق صلاحيات المساحة',
      });
      platformRepo.appendRbacAuditEvent({
        workspaceId: ctx.activeWorkspaceId,
        actorUserId: ctx.user.id,
        actorEmail: ctx.user.email,
        actorRole: ctx.activeRoleSlug,
        action: 'approval.create',
        targetType: 'approval',
        targetId: approval.id,
        decision: 'info',
        details: { actionType, targetResourceId },
      });
      return res.json({ approval, approvalRequests: platformRepo.listApprovalRequests(ctx.activeWorkspaceId) });
    } catch (err) {
      return res.status(400).json({ error: err instanceof Error ? err.message : 'تعذر إرسال طلب الموافقة.' });
    }
  });

  router.post('/approvals/:id/decision', (req, res) => {
    const ctx = getCtx(req);
    const all = platformRepo.listApprovalRequests(ctx.activeWorkspaceId);
    const existing = all.find((a) => a.id === req.params.id);
    if (!existing) return res.status(404).json({ error: 'طلب الموافقة غير موجود.' });
    const guard = canApproveRequest(ctx, existing);
    if (!guard.allowed) {
      platformRepo.appendRbacAuditEvent({
        workspaceId: ctx.activeWorkspaceId,
        actorUserId: ctx.user.id,
        actorEmail: ctx.user.email,
        actorRole: ctx.activeRoleSlug,
        action: 'approval.decision',
        targetType: 'approval',
        targetId: existing.id,
        decision: 'deny',
        details: { reason: guard.reason },
      });
      return res.status(403).json({ error: guard.reason });
    }
    const { decision, reviewNote } = (req.body || {}) as {
      decision?: 'approved' | 'rejected' | 'executed';
      reviewNote?: string;
    };
    const nextStatus = decision === 'rejected' ? 'rejected' : decision === 'executed' ? 'executed' : 'approved';
    const updated = platformRepo.resolveApprovalRequest(ctx.activeWorkspaceId, existing.id, {
      status: nextStatus,
      reviewedByUserId: ctx.user.id,
      reviewedByName: ctx.user.displayName,
      reviewNote,
    });
    platformRepo.appendRbacAuditEvent({
      workspaceId: ctx.activeWorkspaceId,
      actorUserId: ctx.user.id,
      actorEmail: ctx.user.email,
      actorRole: ctx.activeRoleSlug,
      action: `approval.${nextStatus}`,
      targetType: 'approval',
      targetId: existing.id,
      decision: 'allow',
      details: { actionType: existing.actionType, targetResourceId: existing.targetResourceId },
    });
    return res.json({ approval: updated, approvalRequests: platformRepo.listApprovalRequests(ctx.activeWorkspaceId) });
  });

  return router;
}

export function enforceSensitivePermission(
  req: Request,
  res: Response,
  permission: SensitivePermission,
  targetType: string,
  targetId: string
): boolean {
  const ctx = getCtx(req);
  const allowed = hasSensitivePermission(ctx, permission);
  platformRepo.appendRbacAuditEvent({
    workspaceId: ctx.activeWorkspaceId,
    actorUserId: ctx.user.id,
    actorEmail: ctx.user.email,
    actorRole: ctx.activeRoleSlug,
    action: `sensitive.${permission}`,
    targetType,
    targetId,
    decision: allowed ? 'allow' : 'deny',
  });
  if (!allowed) {
    res.status(403).json({
      error: `صلاحية "${permission}" مطلوبة لهذا الإجراء الحساس. يمكنك تقديم طلب موافقة من تبويب المنصة.`,
      requiredPermission: permission,
    });
    return false;
  }
  return true;
}
