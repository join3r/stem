// What a server's /rpc can do beyond the original contract, announced next to
// the channel list on GET /channels (`features`). An old server sends no
// `features`, so a client that finds a name missing simply does not use it.

/**
 * The server reads a /rpc body sent with `content-encoding: gzip`. A client on
 * a slow uplink needs it: a mirrored folder's manifest is ~12 MB of JSON for
 * 90k files, which never finished inside the ten-minute RPC deadline at
 * ~20 KB/s, and gzips to well under 1 MB.
 */
export const RPC_FEATURE_GZIP_BODY = 'rpc-gzip-body';
