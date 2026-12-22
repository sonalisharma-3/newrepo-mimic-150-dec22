import { types } from './access.mjs';
import { views } from './workspace.mjs';
import { refPattern, plain, requireThat } from './common.mjs';

const string = (description, maxLength = 240) => ({ type: 'string', minLength: 1, maxLength, description });
const number = (minimum, maximum) => ({ type: 'integer', minimum, maximum });
const choices = (list) => ({ type: 'string', enum: list });
const obj = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false });
const array = (items, maxItems = 12) => ({ type: 'array', minItems: 1, maxItems, items });
const id = {
  ...string('Exact resource id returned by the platform', 64),
  pattern: '^(?!\\.{1,2}$)[A-Za-z0-9.-]+$',
};
const ref = { ...string('Type/id returned by a source'), pattern: refPattern };
const path = {
  type: 'string',
  maxLength: 384,
  pattern: '^(?:/(?:[^~/]|~[01])*)*$',
  description: 'JSON pointer. Empty string selects the root.',
};
const version = { type: 'string', pattern: '^[1-9][0-9]{0,15}$' };
const evidence = obj({ ref, version }, ['ref', 'version']);
const instant = string('Offset timestamp for the record-version cutoff');
const paging = { offset: number(0, 100000000), limit: number(1, 50), asOf: instant };
const day = { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' };
const baseSelect = obj(
  {
    types: array(choices(types), 8),
    patient: id,
    identifier: string('Exact identifier value or system|value; use with Patient for directory lookup'),
    link: ref,
    terms: array(string('Case-insensitive literal alternatives in labels, codes, identifiers or report text'), 8),
    code: string('Exact concept code'),
    system: string('Code system URI; requires code'),
    status: string('Exact lifecycle/document status'),
    day: { ...day, description: 'Calendar day as written in the source timestamp' },
    from: string('Inclusive clinical instant, including UTC offset'),
    until: string('Exclusive clinical instant, including UTC offset'),
    order: choices(['oldest', 'newest']),
  },
  ['types']
);
const select = obj(
  {
    ...baseSelect.properties,
    linkedTo: {
      ...baseSelect,
      description:
        'Keep rows with a direct FHIR reference to any record matching this second selector in the same patient. Omit its patient to inherit.',
    },
  },
  ['types']
);
const queryExample = { select: { patient: 'patient-id', types: ['Specimen', 'ServiceRequest'] }, limit: 5 };
const tool = (name, description, inputSchema, output, friction, args) => ({
  name,
  description,
  inputSchema,
  output,
  friction,
  example: { method: 'tools/call', params: { name, arguments: args } },
});

export const registry = [
  tool(
    'hospital.info',
    'Discover tools, schemas, source views, snapshot and permission rules.',
    obj({}),
    'The same manifest returned by GET /agent-native/info.',
    'Finding capabilities buried in separate applications.',
    {}
  ),
  tool(
    'records.query',
    'Search visible versioned records and return a paged, cross-type clinical timeline. Use Patient plus identifier to resolve an MRN.',
    obj(
      {
        select,
        viewToken: string('Optional previous result token to detect changed membership or versions'),
        ...paging,
      },
      ['select']
    ),
    'Match total, page, next offset, uncertain-time exclusions, typed values and source links. Use result.asOf on later pages.',
    'Partial lists, hidden times and fragmented histories.',
    queryExample
  ),
  tool(
    'records.inspect',
    'Read the same fields across exact records, including report narrative, references, versions, components or codes.',
    obj(
      {
        patient: id,
        refs: array(ref, 8),
        paths: array(path, 8),
        decodeText: {
          type: 'boolean',
          description: 'Decode selected UTF-8 text/plain attachment /data fields before paging',
        },
        ...paging,
      },
      ['refs']
    ),
    'One source and field window per requested record and pointer. Array/object offsets count entries. String offsets count UTF-16 code units and limit counts 128-unit blocks.',
    'Opening a series of previews and losing comparison context.',
    { refs: ['DiagnosticReport/report-id'], paths: ['/conclusion', '/result'] }
  ),
  tool(
    'records.measure',
    'Compute count, sum, first minus second, or first divided by second, using stored FHIR quantities. Supply one selector or explicit versioned operands.',
    obj(
      {
        select,
        groupBy: array(choices(['type', 'concept', 'status', 'unit', 'day', 'encounter']), 4),
        operation: choices(['count', 'sum', 'difference', 'ratio']),
        path,
        groupOffset: number(0, 100000000),
        operands: array(obj({ ref, version, path }, ['ref', 'version']), 64),
        ...paging,
      },
      ['operation']
    ),
    'Result and unit or explicit gaps, plus a paged operand ledger. The calculation precedes paging. With groupBy, results are paged groups; use groupOffset to page operands in each group. Use paths to Quantity objects, including component/N/valueQuantity.',
    'Manual tallies, transcribed units and ratios detached from their inputs.',
    { operation: 'count', select: queryExample.select }
  ),
  tool(
    'workspace.read',
    'Read a named operational view. Use the view directory for parameters, then select or filter an array by JSON pointer.',
    obj(
      {
        view: choices(Object.keys(views)),
        patient: id,
        id,
        code: string('Exact policy service code'),
        serviceDate: day,
        services: array(string('A requested service code'), 12),
        setting: { type: 'string', pattern: '^[0-9]{2}$', description: 'Two-digit platform place-of-service code' },
        urgency: choices(['standard', 'expedited', 'emergency']),
        series: string('Recorded series UID', 64),
        instance: string('Recorded SOP instance UID', 64),
        frame: number(0, 1000000),
        center: { type: 'number', minimum: -1e9, maximum: 1e9 },
        width: { type: 'number', minimum: 0.000001, maximum: 1e9 },
        level: number(0, 64),
        x: number(0, 100000),
        y: number(0, 100000),
        path,
        term: string('Case-insensitive substring in the array selected by path'),
        ...paging,
      },
      ['view']
    ),
    'Source route, inputs and snapshot, a paged field or indexed matches. A DICOM frame or slide tile also returns an MCP image block.',
    'Cross-application joins, missing selection lists and partially loaded slide tiles.',
    { view: 'catalog', path: '/panels' }
  ),
  tool(
    'records.write',
    'Preview or commit one patient-bound Task, Communication or DocumentReference on a live practice branch through audited FHIR PUT.',
    obj(
      {
        mode: choices(['preview', 'commit']),
        patient: id,
        resource: {
          type: 'object',
          description:
            'Complete native FHIR resource, including status, patient reference and docStatus for a note',
        },
        expectedVersion: {
          type: 'string',
          pattern: '^(0|[1-9][0-9]{0,15})$',
          description: '0 for create; otherwise the previously read version',
        },
        requestKey: string('Stable key for this intent. Reuse on retry.', 128),
        reason: string('Author’s rationale for the audit trace', 600),
        evidence: array(evidence, 12),
      },
      ['mode', 'patient', 'resource', 'expectedVersion', 'requestKey', 'reason']
    ),
    'Proposed or saved reference, version, status and source evidence, or the native OperationOutcome. A correction uses a new version and intent key.',
    'Safe recovery from failed edits and uncertain saves.',
    {
      mode: 'preview',
      patient: 'patient-id',
      resource: {
        resourceType: 'Task',
        for: { reference: 'Patient/patient-id' },
        status: 'requested',
        intent: 'plan',
        description: 'User-authored text',
      },
      expectedVersion: '0',
      requestKey: 'caller-intent-key',
      reason: 'Caller-supplied rationale',
    }
  ),
];

export const manifest = {
  endpoint: '/agent-native/mcp',
  transport:
    'Stateless Streamable HTTP with JSON responses. Initialize, send notifications/initialized, then tools/list or tools/call.',
  scope:
    'Use the existing platform session. Demo clients supply a configured X-Role. A patient session needs a linked patient. Each named view checks the role map. An insurer can use payer views.',
  branch:
    'Use ?branch= or ?_branch= on the endpoint. Default main is read-only. Reuse the returned asOf and branch when paging reads. _asOf is record time; selector.from and until are clinical time.',
  sources:
    'href identifies the native record or route in the selected view. For workspace filters, paths refer to the unfiltered native response. Native clocks and external reference catalogues may change independently of the record snapshot.',
  limits:
    'Use 1–50 entries per page, default 20. Large values have a preview or key index; select their exact pointer to continue. Missing data and unsupported filters require inspection. Duplicate-looking events remain separate.',
  views: Object.entries(views).map(([name, [area, route, recordType]]) => {
    const required = new Set([...route.matchAll(/\{(\w+)\}/g)].map((m) => m[1]));
    if (recordType || ['authorization', 'claim'].includes(name)) for (const k of ['patient', 'id']) required.add(k);
    if (name === 'frame') for (const k of ['series', 'instance']) required.add(k);
    if (name === 'requirement')
      for (const k of ['patient', 'services', 'setting', 'urgency', 'serviceDate']) required.add(k);
    return {
      name,
      area,
      route,
      recordType,
      required: [...required],
      ...(name === 'frame'
        ? {
            description:
              'Zero-based frame, optional center and width. Native uncompressed and RLE pixels. Returns original geometry, sampling step, rescale and window.',
          }
        : {}),
      ...(name === 'slideInfo'
        ? { description: 'Requires a practice branch because the native slide-open route records an audit event.' }
        : {}),
      ...(name === 'requirement'
        ? { description: 'Platform coverage-requirement discovery for the service date.' }
        : {}),
    };
  }),
  tools: registry,
};

export function validate(schema, v, label = 'arguments') {
  if (schema.enum) requireThat(schema.enum.includes(v), label + ' is outside the enumerated values');
  if (schema.type === 'object') {
    requireThat(plain(v), label + ' must be an object');
    for (const key of schema.required || []) requireThat(Object.hasOwn(v, key), label + '.' + key + ' is required');
    if (schema.properties)
      for (const [key, value] of Object.entries(v)) {
        requireThat(Object.hasOwn(schema.properties, key), label + '.' + key + ' is unsupported');
        validate(schema.properties[key], value, label + '.' + key);
      }
  } else if (schema.type === 'array') {
    requireThat(
      Array.isArray(v) && v.length >= schema.minItems && v.length <= schema.maxItems,
      label + ' must be a bounded array'
    );
    v.forEach((item, i) => validate(schema.items, item, label + '[' + i + ']'));
  } else if (schema.type === 'boolean') requireThat(typeof v === 'boolean', label + ' must be true or false');
  else if (schema.type === 'number')
    requireThat(
      Number.isFinite(v) && v >= schema.minimum && v <= schema.maximum,
      label + ' is outside the numeric range'
    );
  else if (schema.type === 'integer')
    requireThat(
      Number.isSafeInteger(v) && v >= schema.minimum && v <= schema.maximum,
      label + ' is outside the integer range'
    );
  else {
    requireThat(
      typeof v === 'string' &&
        (!schema.minLength || v.trim().length >= schema.minLength) &&
        (!schema.maxLength || v.length <= schema.maxLength),
      label + ' must be a string within the documented length'
    );
    if (schema.pattern) requireThat(new RegExp(schema.pattern).test(v), label + ' has an invalid format');
  }
}
