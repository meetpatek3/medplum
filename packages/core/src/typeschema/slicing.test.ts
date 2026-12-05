// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import { readJson } from '@medplum/definitions';
import type { Bundle, ElementDefinition, Resource, StructureDefinition } from '@medplum/fhirtypes';
import { indexStructureDefinitionBundle, parseStructureDefinition } from './types';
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

const COMPLEX = 'http://example.com/StructureDefinition/complex';
const SIMPLE = 'http://example.com/StructureDefinition/simple';
const byUrl = { discriminator: [{ type: 'value' as const, path: 'url' }], rules: 'open' as const };

describe('Slices inside slices', () => {
  beforeAll(() => {
    indexStructureDefinitionBundle(readJson('fhir/r4/profiles-types.json') as Bundle);
    indexStructureDefinitionBundle(readJson('fhir/r4/profiles-resources.json') as Bundle);
  });

  // A complex extension with a required sub-extension, then a simple extension, as the CA Core+ Patient profile has them
  const patientProfile = profile('Patient', [
    {
      id: 'Patient.extension',
      path: 'Patient.extension',
      slicing: byUrl,
      min: 0,
      max: '*',
      type: [{ code: 'Extension' }],
    },
    {
      id: 'Patient.extension:complex',
      path: 'Patient.extension',
      sliceName: 'complex',
      min: 0,
      max: '1',
      type: [{ code: 'Extension', profile: [COMPLEX] }],
    },
    {
      id: 'Patient.extension:complex.extension',
      path: 'Patient.extension.extension',
      slicing: byUrl,
      min: 1,
      max: '*',
      type: [{ code: 'Extension' }],
    },
    {
      id: 'Patient.extension:complex.extension:value',
      path: 'Patient.extension.extension',
      sliceName: 'value',
      min: 1,
      max: '1',
      type: [{ code: 'Extension' }],
    },
    {
      id: 'Patient.extension:complex.extension:value.url',
      path: 'Patient.extension.extension.url',
      min: 1,
      max: '1',
      type: [{ code: 'uri' }],
      fixedUri: 'value',
    },
    {
      id: 'Patient.extension:complex.url',
      path: 'Patient.extension.url',
      min: 1,
      max: '1',
      type: [{ code: 'uri' }],
      fixedUri: COMPLEX,
    },
    {
      id: 'Patient.extension:simple',
      path: 'Patient.extension',
      sliceName: 'simple',
      min: 0,
      max: '1',
      type: [{ code: 'Extension', profile: [SIMPLE] }],
    },
  ]);

  test('Keeps a nested slice on the slice it belongs to', () => {
    const slicing = parseStructureDefinition(patientProfile).elements.extension.slicing;
    expect(slicing?.slices.map((s) => s.name)).toStrictEqual(['complex', 'simple']);
    const complex = slicing?.slices.find((s) => s.name === 'complex');
    expect(complex?.elements.extension.slicing?.slices.map((s) => s.name)).toStrictEqual(['value']);
  });

  test('A nested slice does not constrain the outer slicing', () => {
    expect(errors({ resourceType: 'Patient', extension: [{ url: SIMPLE, valueString: 'x' }] }, patientProfile)).toEqual(
      []
    );
  });

  test('Slicing inside a slice with a discriminator the validator does not support does not fail the profile', () => {
    const mrnProfile = profile('Patient', [
      {
        id: 'Patient.identifier',
        path: 'Patient.identifier',
        slicing: { discriminator: [{ type: 'value', path: 'system' }], rules: 'open' },
        min: 0,
        max: '*',
        type: [{ code: 'Identifier' }],
      },
      { id: 'Patient.identifier:mrn', path: 'Patient.identifier', sliceName: 'mrn', min: 0, max: '1' },
      {
        id: 'Patient.identifier:mrn.extension',
        path: 'Patient.identifier.extension',
        slicing: { discriminator: [{ type: 'exists', path: 'value' }], rules: 'open' },
        min: 0,
        max: '*',
        type: [{ code: 'Extension' }],
      },
      {
        id: 'Patient.identifier:mrn.extension:any',
        path: 'Patient.identifier.extension',
        sliceName: 'any',
        min: 0,
        max: '1',
        type: [{ code: 'Extension' }],
      },
    ]);
    expect(errors({ resourceType: 'Patient' }, mrnProfile)).toEqual([]);
  });

  // Sections sliced by code, each with its own entry slices, as the PS-CA Composition profile has them
  const LOINC = 'http://loinc.org';
  const compositionProfile = profile('Composition', [
    {
      id: 'Composition.section',
      path: 'Composition.section',
      slicing: { discriminator: [{ type: 'pattern', path: 'code' }], rules: 'open' },
      min: 0,
      max: '*',
      type: [{ code: 'BackboneElement' }],
    },
    {
      id: 'Composition.section.code',
      path: 'Composition.section.code',
      min: 0,
      max: '1',
      type: [{ code: 'CodeableConcept' }],
    },
    {
      id: 'Composition.section.entry',
      path: 'Composition.section.entry',
      min: 0,
      max: '*',
      type: [{ code: 'Reference' }],
    },
    {
      id: 'Composition.section:meds',
      path: 'Composition.section',
      sliceName: 'meds',
      min: 1,
      max: '1',
      type: [{ code: 'BackboneElement' }],
    },
    // A nested slice before .code: .code must still land on meds
    {
      id: 'Composition.section:meds.extension',
      path: 'Composition.section.extension',
      slicing: byUrl,
      min: 0,
      max: '*',
      type: [{ code: 'Extension' }],
    },
    {
      id: 'Composition.section:meds.extension:note',
      path: 'Composition.section.extension',
      sliceName: 'note',
      min: 0,
      max: '1',
      type: [{ code: 'Extension', profile: [SIMPLE] }],
    },
    {
      id: 'Composition.section:meds.code',
      path: 'Composition.section.code',
      min: 1,
      max: '1',
      type: [{ code: 'CodeableConcept' }],
      patternCodeableConcept: { coding: [{ system: LOINC, code: '10160-0' }] },
    },
    {
      id: 'Composition.section:meds.entry',
      path: 'Composition.section.entry',
      slicing: { discriminator: [{ type: 'profile', path: 'resolve()' }], rules: 'open' },
      min: 0,
      max: '*',
      type: [{ code: 'Reference' }],
    },
    {
      id: 'Composition.section:meds.entry:statement',
      path: 'Composition.section.entry',
      sliceName: 'statement',
      min: 0,
      max: '*',
      type: [{ code: 'Reference', targetProfile: ['http://example.com/StructureDefinition/statement'] }],
    },
    {
      id: 'Composition.section:allergies',
      path: 'Composition.section',
      sliceName: 'allergies',
      min: 0,
      max: '1',
      type: [{ code: 'BackboneElement' }],
    },
    {
      id: 'Composition.section:allergies.code',
      path: 'Composition.section.code',
      min: 1,
      max: '1',
      type: [{ code: 'CodeableConcept' }],
      patternCodeableConcept: { coding: [{ system: LOINC, code: '48765-2' }] },
    },
  ]);
  const section = (code: string): object => ({
    code: { coding: [{ system: LOINC, code }] },
    entry: [{ reference: 'X/1' }],
  });

  test('Matches each section to its slice, whatever slices it has inside', () => {
    const composition = { resourceType: 'Composition', section: [section('10160-0'), section('48765-2')] };
    expect(errors(composition as Resource, compositionProfile)).toEqual([]);
    const noMeds = { resourceType: 'Composition', section: [section('48765-2')] };
    expect(errors(noMeds as Resource, compositionProfile)).toEqual([
      "Incorrect number of values provided for slice 'meds': expected 1..1, but found 0",
    ]);
  });
});
