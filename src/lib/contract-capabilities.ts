export type AccountRole = 'admin' | 'user' | 'viewer';

export type ContractCapabilities = {
  canViewContract: boolean;
  canEditContract: boolean;
  canEditParkingContract: boolean;
  canViewAuditData: boolean;
};

export function contractCapabilitiesForRole(role: AccountRole): ContractCapabilities {
  const canManage = true;
  return {
    canViewContract: true,
    canEditContract: canManage,
    canEditParkingContract: canManage,
    canViewAuditData: true,
  };
}
