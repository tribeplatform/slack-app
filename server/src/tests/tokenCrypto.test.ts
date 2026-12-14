import {
  decryptFields,
  decryptTokenAtRest,
  encryptFields,
  encryptTokenAtRest,
  hasEncryptedShape,
  isEncryptedSecret,
  isTokenEncryptionEnabled,
  migrateTokenValue,
} from '@/utils/tokenCrypto';

const KEY = 'a'.repeat(64);

describe('credential encryption at rest', () => {
  const env = { ...process.env };
  afterEach(() => {
    process.env = { ...env };
  });

  describe('without ENCRYPTION_KEY', () => {
    beforeEach(() => {
      delete process.env.ENCRYPTION_KEY;
      delete process.env.TOKEN_ENCRYPTION_ROLLBACK;
    });

    it('stores and reads values exactly as before', () => {
      expect(isTokenEncryptionEnabled()).toBe(false);
      expect(encryptTokenAtRest('xoxb-plain-token')).toBe('xoxb-plain-token');
      expect(decryptTokenAtRest('xoxb-plain-token')).toBe('xoxb-plain-token');
      expect(migrateTokenValue('xoxb-plain-token')).toBeUndefined();
    });
  });

  describe('with ENCRYPTION_KEY', () => {
    beforeEach(() => {
      process.env.ENCRYPTION_KEY = KEY;
      delete process.env.TOKEN_ENCRYPTION_ROLLBACK;
    });

    it('encrypts new values and reads them back', () => {
      const stored = encryptTokenAtRest('xoxb-plain-token');
      expect(stored).not.toContain('plain');
      expect(isEncryptedSecret(stored)).toBe(true);
      expect(hasEncryptedShape(stored)).toBe(true);
      expect(decryptTokenAtRest(stored)).toBe('xoxb-plain-token');
    });

    it('reads values stored as plain text before encryption', () => {
      expect(decryptTokenAtRest('xoxb-plain-token')).toBe('xoxb-plain-token');
      expect(decryptTokenAtRest('https://hooks.slack.test/T/B/x')).toBe('https://hooks.slack.test/T/B/x');
    });

    it('never encrypts a value twice', () => {
      const stored = encryptTokenAtRest('xoxb-plain-token');
      expect(encryptTokenAtRest(stored)).toBe(stored);
    });

    it('passes empty values through so partial updates keep working', () => {
      expect(encryptTokenAtRest(undefined)).toBeUndefined();
      expect(encryptTokenAtRest(null)).toBeNull();
      expect(encryptTokenAtRest('')).toBe('');
      expect(decryptTokenAtRest(undefined)).toBeUndefined();
    });

    it('migrates plain text and leaves encrypted values alone', () => {
      const migrated = migrateTokenValue('xoxb-plain-token');
      expect(decryptTokenAtRest(migrated)).toBe('xoxb-plain-token');
      expect(migrateTokenValue(migrated)).toBeUndefined();
    });

    it('does not mistake a value shaped like ciphertext for an encrypted value', () => {
      expect(isEncryptedSecret('aaaa:bbbb:cccc')).toBe(false);
      expect(hasEncryptedShape('aaaa:bbbb:cccc')).toBe(false);
      expect(decryptTokenAtRest('aaaa:bbbb:cccc')).toBe('aaaa:bbbb:cccc');
    });

    it('refuses to encrypt again a value encrypted with another key', () => {
      const stored = encryptTokenAtRest('xoxb-plain-token');
      process.env.ENCRYPTION_KEY = 'b'.repeat(64);
      expect(() => migrateTokenValue(stored)).toThrow('does not decrypt');
    });

    it('accepts a base64 key and a passphrase key', () => {
      process.env.ENCRYPTION_KEY = Buffer.alloc(32, 7).toString('base64');
      expect(decryptTokenAtRest(encryptTokenAtRest('t1'))).toBe('t1');
      process.env.ENCRYPTION_KEY = 'a passphrase';
      expect(decryptTokenAtRest(encryptTokenAtRest('t2'))).toBe('t2');
    });

    it('encrypts only the named fields a write carries', () => {
      const data = encryptFields({ accessToken: 'xoxb-1', url: null, channel: '#general' }, ['accessToken', 'url', 'missing']) as any;
      expect(isEncryptedSecret(data.accessToken)).toBe(true);
      expect(data.url).toBeNull();
      expect('missing' in data).toBe(false);
      expect(data.channel).toBe('#general');
      expect(decryptFields(data, ['accessToken', 'url'])).toMatchObject({ accessToken: 'xoxb-1', channel: '#general' });
    });
  });

  describe('during a rollback', () => {
    it('stops encrypting and turns stored values back into plain text', () => {
      process.env.ENCRYPTION_KEY = KEY;
      const stored = encryptTokenAtRest('xoxb-plain-token');
      process.env.TOKEN_ENCRYPTION_ROLLBACK = 'true';
      expect(isTokenEncryptionEnabled()).toBe(false);
      expect(encryptTokenAtRest('new.token')).toBe('new.token');
      expect(migrateTokenValue(stored)).toBe('xoxb-plain-token');
      expect(migrateTokenValue('xoxb-plain-token')).toBeUndefined();
      expect(decryptTokenAtRest(stored)).toBe('xoxb-plain-token');
    });
  });
});
