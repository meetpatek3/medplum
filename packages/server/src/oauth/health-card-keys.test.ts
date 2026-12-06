// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { isUUID, Operator } from '@medplum/core';
import type { JsonWebKey } from '@medplum/fhirtypes';
import { decodeProtectedHeader, SignJWT } from 'jose';
import { randomUUID } from 'node:crypto';
import { vi } from 'vitest';
import { initAppServices, shutdownApp } from '../app';
import { loadTestConfig } from '../config/loader';
import type { ServerConfig } from '../config/utils';
import { getGlobalSystemRepo, Repository } from '../fhir/repo';
import { generateAccessToken, getHealthCardSigningKey, initKeys, verifyJwt } from './keys';

// The SMART Health Card key, kept apart from the token keys
describe('SMART Health Card key', () => {
  let config: ServerConfig;

  beforeAll(async () => {
    config = await loadTestConfig();
    await initAppServices(config);
  });

  afterAll(async () => {
    await shutdownApp();
  });

  test('Servers starting together on an existing deployment create one card key', async () => {
    const systemRepo = getGlobalSystemRepo();
    const tokenKid = await getTokenKid();
    for (const key of await getActiveCardKeys()) {
      await systemRepo.updateResource<JsonWebKey>({ ...key, active: false });
    }

    await Promise.all([initKeys(config), initKeys(config)]);
    const created = await getActiveCardKeys();
    expect(created).toHaveLength(1);

    await initKeys(config);
    expect((await getActiveCardKeys()).map((key) => key.id)).toStrictEqual([created[0].id]);
    expect(getHealthCardSigningKey().kid).toBe(created[0].kid);
    expect(await getTokenKid()).toBe(tokenKid);
  });

  test('Tokens are signed with a token key when the search returns the card key first', async () => {
    const search = Repository.prototype.searchResources;
    vi.spyOn(Repository.prototype, 'searchResources').mockImplementationOnce(async function (
      this: Repository,
      ...args: Parameters<Repository['searchResources']>
    ) {
      const keys = (await search.apply(this, args)) as JsonWebKey[];
      return keys.sort((a, b) => Number(b.kid !== undefined) - Number(a.kid !== undefined)) as any;
    });
    await initKeys(config);
    vi.restoreAllMocks();

    const token = await generateAccessToken({ login_id: randomUUID(), username: randomUUID(), scope: '', profile: '' });
    expect(isUUID(decodeProtectedHeader(token).kid as string)).toBe(true);
    await expect(verifyJwt(token)).resolves.toBeDefined();
  });

  test('The card key cannot sign a token', async () => {
    await initKeys(config);
    const { privateKey, kid } = getHealthCardSigningKey();
    const [cardKey] = (await getActiveCardKeys()).filter((key) => key.kid === kid);

    for (const tokenKid of [kid, cardKey.id as string]) {
      const token = await new SignJWT({ login_id: randomUUID() })
        .setProtectedHeader({ alg: 'ES256', kid: tokenKid, typ: 'JWT' })
        .setIssuer(config.issuer)
        .setIssuedAt()
        .setExpirationTime('1h')
        .sign(privateKey);
      await expect(verifyJwt(token)).rejects.toThrow('Key not found');
    }
  });
});

async function getActiveCardKeys(): Promise<JsonWebKey[]> {
  const keys = await getGlobalSystemRepo().searchResources<JsonWebKey>({
    resourceType: 'JsonWebKey',
    filters: [{ code: 'active', operator: Operator.EQUALS, value: 'true' }],
  });
  return keys.filter((key) => key.kid !== undefined);
}

async function getTokenKid(): Promise<string | undefined> {
  const token = await generateAccessToken({ login_id: randomUUID(), username: randomUUID(), scope: '', profile: '' });
  return decodeProtectedHeader(token).kid;
}
