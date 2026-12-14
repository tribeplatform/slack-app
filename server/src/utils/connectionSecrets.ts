import { decryptFields, encryptFields } from '@/utils/tokenCrypto';

/**
 * The fields of a Slack connection that are encrypted at rest: the bot token and the incoming
 * webhook URL, which each let anyone post into the channel. Writes go through
 * `encryptConnectionSecrets` and reads through `decryptConnectionSecrets`, so callers always
 * work with plain text.
 */
export const CONNECTION_SECRET_FIELDS = ['accessToken', 'url'] as const;

export const encryptConnectionSecrets = <T>(connection: T): T => encryptFields(connection, CONNECTION_SECRET_FIELDS);

export const decryptConnectionSecrets = <T>(connection: T): T => decryptFields(connection, CONNECTION_SECRET_FIELDS);
