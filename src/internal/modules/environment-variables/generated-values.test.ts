import { expect, spyOn, test } from "bun:test";
import { Option, Schema } from "effect";
import { webcrypto } from "node:crypto";
import { generateVariables, type GeneratedVariables } from "./generated-values";

const KEY_PAIR = { type: "es256KeyPair", publicJwksVariable: "JWT_JWKS" } as const;
const valueOf = (variables: GeneratedVariables, name: string) => Option.getOrThrow(Option.fromUndefinedOr(variables.get(name)));

test("random bytes are base64 after the prefix, and differ each time", async () => {
  const spec = { type: "randomBytes", bytes: 32, prefix: "1:" } as const;
  const first = valueOf(await generateVariables("CONNECTION_KEY", spec), "CONNECTION_KEY");
  const second = valueOf(await generateVariables("CONNECTION_KEY", spec), "CONNECTION_KEY");
  expect(first.startsWith("1:")).toBe(true);
  expect(Buffer.from(first.slice(2), "base64")).toHaveLength(32);
  expect(first).not.toBe(second);
});

test("an ES256 pair's JWKS data URI verifies what its private key signs", async () => {
  const variables = await generateVariables("JWT_PRIVATE_KEY", KEY_PAIR);
  const PublicKey = Schema.Struct({ crv: Schema.String, kty: Schema.String, x: Schema.String, y: Schema.String, kid: Schema.String });
  const PrivateKey = Schema.Struct({ ...PublicKey.fields, d: Schema.String });
  const privateJwk = Schema.decodeUnknownSync(Schema.fromJsonString(PrivateKey))(valueOf(variables, "JWT_PRIVATE_KEY"));
  const dataUri = valueOf(variables, "JWT_JWKS");
  const DATA_URI_START = "data:text/plain;charset=utf-8;base64,";
  expect(dataUri.startsWith(DATA_URI_START)).toBe(true);
  const jwksJson = Buffer.from(dataUri.slice(DATA_URI_START.length), "base64").toString();
  const {
    keys: [publicJwk],
  } = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({ keys: Schema.Tuple([PublicKey]) })))(jwksJson);
  expect(publicJwk.kid).toBe(privateJwk.kid);

  const algorithm = { name: "ECDSA", namedCurve: "P-256" } as const;
  const signingKey = await webcrypto.subtle.importKey("jwk", privateJwk, algorithm, false, ["sign"]);
  const verifyingKey = await webcrypto.subtle.importKey("jwk", publicJwk, algorithm, false, ["verify"]);
  const message = new TextEncoder().encode("header.payload");
  const signature = await webcrypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, signingKey, message);
  expect(await webcrypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, verifyingKey, signature, message)).toBe(true);
});

test("the published half of an ES256 pair holds these parts, in this order, and never the private one", async () => {
  const variables = await generateVariables("JWT_PRIVATE_KEY", KEY_PAIR);
  const jwks = Buffer.from(valueOf(variables, "JWT_JWKS").replace(/^.*base64,/, ""), "base64").toString();
  expect(jwks).toMatch(
    /^\{"keys":\[\{"crv":"P-256","ext":true,"key_ops":\["verify"\],"kty":"EC","x":"[\w-]{43}","y":"[\w-]{43}","kid":"[\w-]{43}","alg":"ES256","use":"sig"\}\]\}$/,
  );
});

test("a key WebCrypto exports without one of its parts is refused, not stored, and the refusal does not echo it", async () => {
  const exportKey = spyOn(webcrypto.subtle, "exportKey").mockResolvedValue({
    crv: "P-256",
    d: "private-part",
    ext: true,
    key_ops: ["sign"],
    kty: "EC",
    x: "x",
  });
  try {
    const outcome = await generateVariables("JWT_PRIVATE_KEY", KEY_PAIR).then(() => "stored", String);
    expect(outcome).toContain('at ["y"]');
    expect(outcome).not.toContain("private-part");
  } finally {
    exportKey.mockRestore();
  }
});
