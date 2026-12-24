import { createHash, randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";

const derive = promisify<string, Buffer, number, Buffer>(scrypt);

export const newToken = () => randomBytes(32).toString("base64url");
export const hashToken = (token: string) => createHash("sha256").update(token).digest("hex");

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  return `${salt.toString("hex")}:${(await derive(password, salt, 64)).toString("hex")}`;
}

// Verified when the account does not exist, so response time does not reveal which emails are registered.
const decoy = hashPassword(newToken());

export async function verifyPassword(password: string, stored: string | undefined): Promise<boolean> {
  const [salt, hash] = (stored ?? (await decoy)).split(":");
  const actual = await derive(password, Buffer.from(salt!, "hex"), 64);
  return timingSafeEqual(actual, Buffer.from(hash!, "hex")) && stored !== undefined;
}
