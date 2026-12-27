/**
 * Whether an account may use `/mcp/private`. `MCP_PRIVATE_USER_IDS` is a comma-separated list of user
 * ids; unset or blank (how an unset GitHub variable deploys) admits nobody.
 */
export function isPrivateMcpUser(userId: string) {
    const allowedIds = (process.env.MCP_PRIVATE_USER_IDS ?? '').split(',').map((id) => id.trim());
    return userId !== '' && allowedIds.includes(userId);
}
