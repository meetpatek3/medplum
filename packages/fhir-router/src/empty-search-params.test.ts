// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { indexSearchParameterBundle, indexStructureDefinitionBundle } from '@medplum/core';
import { readJson } from '@medplum/definitions';
import type { Bundle, Organization, Patient, SearchParameter } from '@medplum/fhirtypes';
import { FhirRouter, makeSimpleRequest } from './fhirrouter';
import { MemoryRepository } from './repo';

// A search parameter with an empty value is ignored, as FHIR R4 requires:
// https://hl7.org/fhir/R4/search.html#errors
describe('Empty search parameters', () => {
  const router = new FhirRouter();
  const repo = new MemoryRepository();
  let older: Patient;
  let newer: Patient;
  let organization: Organization;

  beforeAll(async () => {
    indexStructureDefinitionBundle(readJson('fhir/r4/profiles-types.json') as Bundle);
    indexStructureDefinitionBundle(readJson('fhir/r4/profiles-resources.json') as Bundle);
    indexSearchParameterBundle(readJson('fhir/r4/search-parameters.json') as Bundle<SearchParameter>);
    older = await repo.createResource<Patient>({ resourceType: 'Patient', birthDate: '1990-01-01' });
    newer = await repo.createResource<Patient>({ resourceType: 'Patient', birthDate: '2005-01-01' });
    organization = await repo.createResource<Organization>({ resourceType: 'Organization', name: 'Only one' });
  });

  const ids = async (method: 'GET' | 'POST', url: string, body?: object): Promise<(string | undefined)[]> => {
    const [outcome, bundle] = await router.handleRequest(makeSimpleRequest(method, url, body), repo);
    expect(outcome.id).toBe('ok');
    return ((bundle as Bundle).entry ?? []).map((e) => e.resource?.id).sort();
  };

  test.each([
    ['an empty date', 'birthdate='],
    ['an empty token', 'gender=&identifier='],
  ])('A search ignores %s', async (_name, empty) => {
    expect(await ids('GET', `/Patient?_id=${older.id}&${empty}`)).toStrictEqual([older.id]);
  });

  test('A search keeps the other value of a repeated parameter', async () => {
    expect(await ids('GET', '/Patient?birthdate=ge2000-01-01&birthdate=')).toStrictEqual([newer.id]);
    expect(await ids('POST', '/Patient/_search', { birthdate: ['ge2000-01-01', ''], gender: '' })).toStrictEqual([
      newer.id,
    ]);
  });

  test('Conditional delete and patch keep an empty criterion, which matches nothing', async () => {
    const [deleted] = await router.handleRequest(makeSimpleRequest('DELETE', '/Organization?identifier='), repo);
    expect(deleted.id).toBe('ok');
    const patch = [{ op: 'replace', path: '/name', value: 'Changed' }];
    const [patched] = await router.handleRequest(makeSimpleRequest('PATCH', '/Organization?identifier=', patch), repo);
    expect(patched.issue?.[0]?.code).toBe('not-found');
    expect((await repo.readResource<Organization>('Organization', organization.id as string)).name).toBe('Only one');
  });
});
