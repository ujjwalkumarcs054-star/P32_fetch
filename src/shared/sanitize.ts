/**
 * Redacts connection strings, embedded URL credentials, and key=value secrets
 * from error messages before logging or printing to stdout/stderr.
 */
export function sanitizeErrorMessage(err: unknown): string {
  const raw =
    err instanceof Error
      ? err.message
      : typeof err === 'string'
        ? err
        : 'Unexpected error';

  return raw
    // Redact postgres:// / postgresql:// / mysql:// / mongodb:// / redis:// / amqp:// URIs
    .replace(/\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|rediss?|amqps?):\/\/[^\s'"`]+/gi, '[REDACTED_DB_URL]')
    // Redact user:pass@ in any URL
    .replace(/(https?:\/\/)([^/\s:@]+):([^/\s@]+)@/gi, '$1[REDACTED]:[REDACTED]@')
    // Redact bearer tokens if ever echoed in an error string
    .replace(/\bnkf_[A-Za-z0-9_-]{8,}\b/g, '[REDACTED_TOKEN]')
    // Redact password=... style fragments
    .replace(/(password\s*[=:]\s*)([^\s,;]+)/gi, '$1[REDACTED]');
}
