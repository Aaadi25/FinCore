/** RBAC: role -> permission set. Resource-level checks (ownership, tenant) are applied in services. */
export type Role = 'customer' | 'support_agent' | 'operations_analyst' | 'finance_admin' | 'platform_admin';

export const PERMISSIONS = {
  'self:banking': ['customer'],
  'customer:read_any': ['support_agent', 'operations_analyst', 'finance_admin', 'platform_admin'],
  'transfer:read_any': ['support_agent', 'operations_analyst', 'finance_admin'],
  'transfer:reverse': ['finance_admin'],
  'refund:create': ['finance_admin'],
  'dispute:manage': ['support_agent', 'finance_admin'],
  'dispute:resolve': ['finance_admin'],
  'risk:read': ['operations_analyst', 'finance_admin', 'platform_admin'],
  'risk:review': ['operations_analyst'],
  'recon:run': ['operations_analyst', 'finance_admin'],
  'settlement:import': ['operations_analyst', 'finance_admin'],
  'ledger:inspect': ['operations_analyst', 'finance_admin', 'platform_admin'],
  'audit:read': ['finance_admin', 'platform_admin'],
  'admin:users': ['platform_admin'],
  'admin:flags': ['platform_admin'],
  'jobs:recover': ['platform_admin', 'operations_analyst'],
  'ai:assistant': ['customer', 'support_agent', 'operations_analyst', 'finance_admin'],
  'ai:agent_run': ['support_agent', 'finance_admin'],
  'ai:agent_approve': ['finance_admin'],
  'ai:metrics': ['platform_admin', 'operations_analyst'],
} as const satisfies Record<string, readonly Role[]>;

export type Permission = keyof typeof PERMISSIONS;

export function can(role: Role, perm: Permission): boolean {
  return (PERMISSIONS[perm] as readonly Role[]).includes(role);
}
