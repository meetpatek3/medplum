// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { readJson } from '@medplum/definitions';
import type { Bundle, ElementDefinition, Resource, StructureDefinition } from '@medplum/fhirtypes';
import { indexStructureDefinitionBundle } from './types';
import { validateResource } from './validation';

function profile(type: string, elements: ElementDefinition[]): StructureDefinition {
  return {
    resourceType: 'StructureDefinition',
    url: `http://example.com/StructureDefinition/${type}-slices`,
    name: `${type}Slices`,
    status: 'active',
    kind: 'resource',
    abstract: false,
    type,
    derivation: 'constraint',
    snapshot: { element: [{ id: type, path: type, min: 0, max: '*' }, ...elements] },
  };
}

function errors(resource: Resource, sd: StructureDefinition): string[] {
  try {
    validateResource(resource, { profile: sd });
    return [];
  } catch (err: any) {
    if (!err.outcome) {
      throw err;
    }
    return err.outcome.issue.map((i: any) => i.details.text);
  }
}

const SIMPLE = 'http://example.com/StructureDefinition/simple';
const byUrl = { discriminator: [{ type: 'value' as const, path: 'url' }], rules: 'open' as const };

describe('Slice discriminators', () => {
  beforeAll(() => {
    indexStructureDefinitionBundle(readJson('fhir/r4/profiles-types.json') as Bundle);
    indexStructureDefinitionBundle(readJson('fhir/r4/profiles-resources.json') as Bundle);
  });

  // An extension slice that names its extension only by type.profile, with no url element, as snapshots generated
  // from FHIR Shorthand do
  const extensionProfile = profile('Patient', [
    {
      id: 'Patient.extension',
      path: 'Patient.extension',
      slicing: byUrl,
      min: 0,
      max: '*',
      type: [{ code: 'Extension' }],
    },
    {
      id: 'Patient.extension:simple',
      path: 'Patient.extension',
      sliceName: 'simple',
      min: 1,
      max: '1',
      type: [{ code: 'Extension', profile: [SIMPLE] }],
    },
  ]);

  test('Matches an extension slice named only by its profile', () => {
    const patient = (...urls: string[]): Resource => ({
      resourceType: 'Patient',
      extension: urls.map((url) => ({ url, valueString: 'x' })),
    });
    expect(errors(patient(SIMPLE), extensionProfile)).toEqual([]);
    expect(errors(patient('http://example.com/other'), extensionProfile)).toEqual([
      "Incorrect number of values provided for slice 'simple': expected 1..1, but found 0",
    ]);
    expect(errors(patient(SIMPLE, SIMPLE), extensionProfile)).toEqual([
      "Incorrect number of values provided for slice 'simple': expected 1..1, but found 2",
    ]);
  });

  // Entries sliced by the type and profile of their resource, as the PS-CA document Bundle slices them
  const PATIENT = 'http://example.com/StructureDefinition/patient';
  const bundleProfile = profile('Bundle', [
    { id: 'Bundle.type', path: 'Bundle.type', min: 1, max: '1', type: [{ code: 'code' }] },
    {
      id: 'Bundle.entry',
      path: 'Bundle.entry',
      slicing: {
        discriminator: [
          { type: 'type', path: 'resource' },
          { type: 'profile', path: 'resource' },
        ],
        rules: 'open',
      },
      min: 0,
      max: '*',
      type: [{ code: 'BackboneElement' }],
    },
    { id: 'Bundle.entry.resource', path: 'Bundle.entry.resource', min: 0, max: '1', type: [{ code: 'Resource' }] },
    {
      id: 'Bundle.entry:patient',
      path: 'Bundle.entry',
      sliceName: 'patient',
      min: 1,
      max: '1',
      type: [{ code: 'BackboneElement' }],
    },
    {
      id: 'Bundle.entry:patient.resource',
      path: 'Bundle.entry.resource',
      min: 1,
      max: '1',
      type: [{ code: 'Patient', profile: [PATIENT] }],
    },
  ]);

  test('Matches a profile discriminator by the resource meta.profile', () => {
    const bundle = (patient: object): Resource => ({
      resourceType: 'Bundle',
      type: 'collection',
      entry: [{ resource: { resourceType: 'Patient', ...patient } }],
    });
    const missing = ["Incorrect number of values provided for slice 'patient': expected 1..1, but found 0"];
    expect(errors(bundle({ meta: { profile: [PATIENT] } }), bundleProfile)).toEqual([]);
    expect(errors(bundle({ meta: { profile: [`${PATIENT}|1.0.0`] } }), bundleProfile)).toEqual([]);
    expect(errors(bundle({}), bundleProfile)).toEqual(missing);
    expect(
      errors(bundle({ meta: { profile: ['http://example.com/StructureDefinition/other'] } }), bundleProfile)
    ).toEqual(missing);
    const practitioner: Resource = {
      resourceType: 'Bundle',
      type: 'collection',
      entry: [{ resource: { resourceType: 'Practitioner', meta: { profile: [PATIENT] } } }],
    };
    expect(errors(practitioner, bundleProfile)).toEqual(missing);
  });

  // Components sliced by the type of their value[x], and value[x] itself sliced by type
  const observationProfile = profile('Observation', [
    { id: 'Observation.status', path: 'Observation.status', min: 1, max: '1', type: [{ code: 'code' }] },
    { id: 'Observation.code', path: 'Observation.code', min: 1, max: '1', type: [{ code: 'CodeableConcept' }] },
    {
      id: 'Observation.value[x]',
      path: 'Observation.value[x]',
      slicing: { discriminator: [{ type: 'type', path: '$this' }], rules: 'open' },
      min: 0,
      max: '1',
      type: [{ code: 'Quantity' }, { code: 'string' }],
    },
    {
      id: 'Observation.value[x]:valueQuantity',
      path: 'Observation.value[x]',
      sliceName: 'valueQuantity',
      min: 1,
      max: '1',
      type: [{ code: 'Quantity' }],
    },
    {
      id: 'Observation.component',
      path: 'Observation.component',
      slicing: { discriminator: [{ type: 'type', path: 'value' }], rules: 'open' },
      min: 0,
      max: '*',
      type: [{ code: 'BackboneElement' }],
    },
    {
      id: 'Observation.component.code',
      path: 'Observation.component.code',
      min: 1,
      max: '1',
      type: [{ code: 'CodeableConcept' }],
    },
    {
      id: 'Observation.component.value[x]',
      path: 'Observation.component.value[x]',
      min: 0,
      max: '1',
      type: [{ code: 'Quantity' }, { code: 'string' }],
    },
    {
      id: 'Observation.component:numeric',
      path: 'Observation.component',
      sliceName: 'numeric',
      min: 1,
      max: '1',
      type: [{ code: 'BackboneElement' }],
    },
    {
      id: 'Observation.component:numeric.value[x]',
      path: 'Observation.component.value[x]',
      min: 1,
      max: '1',
      type: [{ code: 'Quantity' }],
    },
  ]);

  test('Matches a type discriminator by the type of a choice element', () => {
    const observation = (value: object, component: object): Resource => ({
      resourceType: 'Observation',
      status: 'final',
      code: { text: 'x' },
      ...value,
      component: [{ code: { text: 'c' }, ...component }],
    });
    const quantity = { valueQuantity: { value: 1 } };
    const text = { valueString: 'x' };
    expect(errors(observation(quantity, quantity), observationProfile)).toEqual([]);
    expect(errors(observation(text, quantity), observationProfile)).toEqual([
      "Incorrect number of values provided for slice 'valueQuantity': expected 1..1, but found 0",
    ]);
    expect(errors(observation(quantity, text), observationProfile)).toEqual([
      "Incorrect number of values provided for slice 'numeric': expected 1..1, but found 0",
    ]);
  });
});
