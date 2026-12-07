// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { WithId } from '@medplum/core';
import { OperationOutcomeError, allOk, badRequest, getStatus } from '@medplum/core';
import type { FhirRequest, FhirResponse } from '@medplum/fhir-router';
import type {
  CodeSystem,
  CodeSystemProperty,
  CodeableConcept,
  Coding,
  ValueSet,
  ValueSetComposeInclude,
  ValueSetComposeIncludeFilter,
} from '@medplum/fhirtypes';
import { getAuthenticatedContext } from '../../context';
import type { Repository } from '../repo';
import { repoAccess } from '../repository/access-tracker';
import { Column, SelectQuery, SqlFunction } from '../sql';
import { validateCoding } from './codesystemvalidatecode';
import { getOperationDefinition } from './definitions';
import { hydrateCodeSystemProperties } from './expand';
import { buildOutputParameters, parseInputParameters } from './utils/parameters';
import {
  addPropertyFilter,
  findAncestor,
  findTerminologyResource,
  getParentProperty,
  selectCoding,
} from './utils/terminology';

const operation = getOperationDefinition('ValueSet', 'validate-code');

type ValueSetValidateCodeParameters = {
  url?: string;
  code?: string;
  system?: string;
  coding?: Coding;
  codeableConcept?: CodeableConcept;
  display?: string;
  abstract?: boolean;
};

// Implements FHIR "Value Set Validation"
// http://hl7.org/fhir/R4/valueset-operation-validate-code.html

export async function valueSetValidateOperation(req: FhirRequest): Promise<FhirResponse> {
  const params = parseInputParameters<ValueSetValidateCodeParameters>(operation, req);
  const repo = getAuthenticatedContext().repo;

  let valueSet: ValueSet;
  if (req.params.id) {
    valueSet = await repo.readResource<ValueSet>('ValueSet', req.params.id);
  } else if (params.url) {
    valueSet = await findTerminologyResource<ValueSet>(repo, 'ValueSet', params.url);
  } else {
    return [badRequest('No ValueSet specified')];
  }

  const codings: Coding[] = [];
  if (params.system && params.code) {
    codings.push({ system: params.system, code: params.code, display: params.display });
  } else if (params.coding) {
    codings.push(params.coding);
  } else if (params.codeableConcept?.coding) {
    codings.push(...params.codeableConcept.coding);
  } else {
    return [badRequest('No coding specified')];
  }

  const found = await validateCodingInValueSet(repo, valueSet, codings);

  const output = {
    result: Boolean(found) && (!params.display || found?.display === params.display),
    display: found?.display,
  };

  return [allOk, buildOutputParameters(operation, output)];
}

export async function validateCodingInValueSet(
  repo: Repository,
  valueSet: ValueSet,
  codings: Coding[]
): Promise<Coding | undefined> {
  if (valueSet.expansion && !valueSet.expansion.parameter) {
    const found = valueSet.expansion.contains?.find((e) =>
      codings.some((c) => e.system === c.system && e.code === c.code)
    );
    return (
      found &&
      checkInCodeSystem(repo, { ...found, system: found.system ?? valueSet.compose?.include?.[0]?.system }, found)
    );
  }
  // When a code matched an include but its code system does not have it, try the next include. A code with no system,
  // such as Task.intent "order", matches the first include of R4's task-intent, which takes the whole task-intent code
  // system, and the include that lists "order" comes later.
  for (const include of valueSet.compose?.include ?? []) {
    const found = await findIncludedCode(repo, include, ...codings);
    const checked =
      found &&
      (await checkInCodeSystem(
        repo,
        found,
        include.concept?.find((c) => c.code === found.code)
      ));
    if (checked) {
      return checked;
    }
  }
  return undefined;
}

/**
 * Checks a code the value set takes against its code system.
 * @param repo - The repository.
 * @param found - The code, with the system of the include it matched.
 * @param listed - The value set's own entry for the code, from its compose or its expansion, when it lists the code.
 * @returns The code with its display; or undefined when it has no system, or when the server holds codes for its code
 * system and the code is not one of them, or is not listed and the code system lacks it.
 */
async function checkInCodeSystem(
  repo: Repository,
  found: Coding,
  listed?: Pick<Coding, 'display'>
): Promise<Coding | undefined> {
  if (!found.system) {
    return undefined;
  }
  // Only "not found" (400) means no CodeSystem. Any other error, such as a serialization failure inside a
  // transaction, goes to the caller, which can retry it.
  const codeSystem = await findTerminologyResource<CodeSystem>(repo, 'CodeSystem', found.system).catch((err) => {
    if (err instanceof OperationOutcomeError && getStatus(err.outcome) === 400) {
      return undefined;
    }
    throw err;
  });
  const checked = await validateCoding(
    repo,
    codeSystem && codeSystem.content !== 'example' ? codeSystem : found.system,
    found
  );
  if (checked || !listed || !codeSystem) {
    return checked;
  }
  // A code the value set lists by name is in it while the server holds none of its code system's codes, such as UCUM's
  // "d" in R4's units-of-time: HL7 Terminology publishes UCUM, SNOMED CT and LOINC as empty "not-present" CodeSystems.
  // Once codes are loaded, a listed code must be one of them.
  const anyCode = await new SelectQuery('Coding')
    .column('id')
    .where('system', '=', codeSystem.id)
    .limit(1)
    .execute(repo.getDatabaseClient(repoAccess.sqlRead('CodeSystem', { source: 'valuesetvalidatecode.anyCode' })));
  return anyCode.length ? undefined : { ...found, display: listed.display ?? found.display };
}

async function findIncludedCode(
  repo: Repository,
  include: ValueSetComposeInclude,
  ...codings: Coding[]
): Promise<Coding | undefined> {
  if (!include.system) {
    throw new OperationOutcomeError(
      badRequest('Missing system URL for ValueSet include', 'ValueSet.compose.include.system')
    );
  }

  const candidates = codings.filter((c) => c.code && (!c.system || c.system === include.system)) as (Coding & {
    code: string;
  })[];
  if (!candidates.length) {
    return undefined;
  }

  let found: (Coding & { code: string }) | undefined;
  if (include.concept) {
    found = candidates.find((c) => include.concept?.some((i) => i.code === c.code));
  } else if (include.filter) {
    const codeSystem = await findTerminologyResource<CodeSystem>(repo, 'CodeSystem', include.system);
    // used on non resource type tables derived from CodeSystem
    const db = repo.getDatabaseClient(
      repoAccess.sqlRead('CodeSystem', { source: 'valuesetvalidatecode.includeHasCoding' })
    );
    await hydrateCodeSystemProperties(db, codeSystem);

    // Validate every candidate code against all filters in a single query, rather than one query per candidate
    // (and previously one per filter). The first candidate present in the result, in input order, is the match.
    const query = buildFilterQuery(
      candidates.map((c) => c.code),
      include.filter,
      codeSystem
    );
    if (query) {
      const results = await query.execute(db);
      const matched = results.map((row) => row.code);
      found = candidates.find((c) => matched.includes(c.code));
    }
  } else {
    found = candidates[0]; // Default pass when any code from system is acceptable
  }

  // A candidate may carry no system of its own; stamp the matching include's system so the caller sees the correct CodeSystem
  return found ? { ...found, system: include.system } : undefined;
}

/**
 * Builds a single query selecting whichever of the given codes satisfy every filter, combining the filters as
 * AND-ed predicates. Returns undefined when a filter can never be satisfied (unknown op or missing property), in
 * which case no code belongs to the include.
 * @param codes - The codes being validated; all are checked in one query.
 * @param filters - The filters from the ValueSet include, all of which must be satisfied.
 * @param codeSystem - The CodeSystem the codes are drawn from, with hydrated property IDs.
 * @returns A query selecting the codes that satisfy all filters, or undefined if none can.
 */
function buildFilterQuery(
  codes: string[],
  filters: ValueSetComposeIncludeFilter[],
  codeSystem: WithId<CodeSystem>
): SelectQuery | undefined {
  const { logger } = getAuthenticatedContext();
  const query = selectCoding(codeSystem.id, ...codes);

  for (const filter of filters) {
    switch (filter.op) {
      case '=':
      case 'in': {
        const property = codeSystem.property?.find((p) => p.code === filter.property);
        if (!property?.id) {
          return undefined;
        }
        addPropertyFilter(query, filter, property as WithId<CodeSystemProperty>);
        break;
      }
      case 'is-a':
      case 'descendent-of': {
        const parentProperty = getParentProperty(codeSystem);
        if (!parentProperty.id) {
          return undefined;
        }
        // Correlated EXISTS walking up from the candidate's own row, so the ancestry check composes with the
        // other filters on the same query rather than requiring a separate round-trip.
        const base = new SelectQuery('Coding', undefined, 'origin')
          .column('id')
          .column('code')
          .column('synonymOf')
          .where(new Column('origin', 'system'), '=', codeSystem.id)
          .where(new Column('origin', 'code'), '=', new Column(query.effectiveTableName, 'code'));
        const ancestorQuery = findAncestor(
          base,
          codeSystem,
          parentProperty as WithId<CodeSystemProperty>,
          filter.value
        );
        query.whereExpr(new SqlFunction('EXISTS', [ancestorQuery]));
        if (filter.op !== 'is-a') {
          query.where('code', '!=', filter.value);
        }
        break;
      }
      default:
        logger.warn('Unknown filter type in ValueSet', { filter: filter.op });
        return undefined; // Unknown filter type, don't make DB query with incorrect filters
    }
  }

  return query;
}
