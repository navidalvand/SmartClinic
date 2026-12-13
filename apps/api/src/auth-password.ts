import { randomBytes } from "node:crypto";
import { argon2id, hash, verify } from "argon2";

const options = Object.freeze({
  type: argon2id,
  memoryCost: 19 * 1024,
  timeCost: 2,
  parallelism: 1,
});

export const MIN_PASSWORD_LENGTH = 12;
export const MAX_PASSWORD_LENGTH = 128;

export function passwordWithinBounds(password: string): boolean {
  const size = [...password].length;
  return size >= MIN_PASSWORD_LENGTH && size <= MAX_PASSWORD_LENGTH;
}

export function hashPassword(password: string): Promise<string> {
  if (!passwordWithinBounds(password)) {
    throw new Error("Password length is outside the configured bounds.");
  }
  return hash(password, options);
}

export function verifyPassword(encoded: string, password: string): Promise<boolean> {
  return verify(encoded, password);
}

// Always spend one verification for a validly formed credential submission,
// even when no active account matches. The cached digest is not a credential.
let dummy: Promise<string> | undefined;
export function dummyPasswordHash(): Promise<string> {
  dummy ??= hashPassword(randomBytes(32).toString("hex")).catch((error: unknown) => {
    dummy = undefined;
    throw error;
  });
  return dummy;
}
