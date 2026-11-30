// src/core/secret-type.ts
// Guess a secret's type from its key name. Shared so that secrets added by hand,
// imported over HTTP, and imported through MCP all get the same type.

export function detectSecretType(key: string): string {
  const k = key.toUpperCase();
  if (k.includes('API_KEY') || k.includes('APIKEY')) return 'api_key';
  if (k.includes('SECRET') || k.includes('PRIVATE')) return 'secret';
  if (k.includes('TOKEN') || k.includes('JWT')) return 'token';
  if (k.includes('PASSWORD') || k.includes('PASSWD') || k.includes('PWD')) return 'password';
  if (k.includes('DATABASE') || k.includes('DB_') || k.includes('_URL') || k.includes('_URI'))
    return 'connection';
  if (k.includes('WEBHOOK') || k.includes('ENDPOINT')) return 'url';
  if (k.includes('CERTIFICATE') || k.includes('CERT') || k.includes('PEM')) return 'certificate';
  return 'generic';
}
