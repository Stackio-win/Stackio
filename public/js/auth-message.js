export function buildAuthMessage({
  domain,
  address,
  chainId,
  nonce,
  issuedAt,
  expiresAt
}) {
  const normalizedAddress = String(address).toLowerCase();
  return [
    `${domain} wants you to sign in with your Ethereum account:`,
    normalizedAddress,
    "",
    "Sign in to Stackio.",
    "",
    `URI: https://${domain}`,
    "Version: 1",
    `Chain ID: ${chainId}`,
    `Nonce: ${nonce}`,
    `Issued At: ${issuedAt}`,
    `Expiration Time: ${expiresAt}`
  ].join("\n");
}
