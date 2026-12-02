import { sanitizeAuditData } from './auditDetails.js';
import { MAX_CAMBIOS, MAX_REGISTRO } from './auditCambios.js';

// The values of one audit_logs row, in column order. MySQL refuses the whole row when a value is undefined,
// which lost entries whose request ended without an IP (the client closed the connection first). Any missing
// value is stored as NULL instead, and `faltantes` names them so the cause can still be traced in the log.
export function auditLogRow({
  userId = null, userEmail = '', action, requestPath, statusCode, ipAddress, registro = null, cambios = null, details = null,
}) {
  const detalles = details === null || details === undefined ? null : JSON.stringify(sanitizeAuditData(details)) ?? null;
  const columnas = {
    user_id: userId, user_email: userEmail, method: action, request_path: requestPath, status_code: statusCode,
    registro: registro ? String(registro).slice(0, MAX_REGISTRO) : null,
    cambios: cambios ? String(cambios).slice(0, MAX_CAMBIOS) : null,
    ip_address: ipAddress, details: detalles,
  };
  const faltantes = Object.keys(columnas).filter((columna) => columnas[columna] === undefined);
  return { valores: Object.values(columnas).map((valor) => valor ?? null), faltantes };
}
