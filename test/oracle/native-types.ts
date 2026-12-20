// Compare a real JSON configuration document to its declared schema without reporting any configured values.
// Usage: node test/oracle/native-types.ts SCHEMA.json DOCUMENT.json
import { jsonObservations, nativeMismatches } from '../../lib/native-types.ts';
import { load } from '../../lib/repo.ts';

if (import.meta.main) {
  const [schema, document] = process.argv.slice(2);
  if (!schema || !document) throw new Error('Provide the schema and native JSON document');
  const declared = load(schema);
  let native: unknown;
  try {
    native = load(document);
  } catch {
    throw new Error('Unable to read a valid native JSON configuration document');
  }
  const mismatches = nativeMismatches(declared, jsonObservations(native), false);
  console.log(JSON.stringify(mismatches, null, 2));
}
