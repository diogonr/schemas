// The generator of a 1Password Helm chart that publishes no values.schema.json, from its values.yaml at a release tag.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { undocumented } from '../../lib/docs.ts';
import { type Context, defineGenerator } from '../../lib/generator.ts';
import { bytes, request } from '../../lib/upstream.ts';
import { tagged } from '../../lib/versions.ts';
import { describeValues, parameterDocs, readmeDocs, values, yaml } from './helm.ts';

interface Chart {
  app: string;
  repository: string;
  directory: string;
  // What the chart's tags start with, as `op-scim-bridge-`.
  prefix: string;
  title: string;
}

// The SCIM chart locks a version of Redis. Modern releases use Bitnami's public Docker Hub OCI chart; read its
// documentation at the locked release, checking the content digest before reading values.yaml from the archive.
async function redisDocumentation(directory: string, { raw, download }: Context): Promise<Map<string, string>> {
  let lock: string;
  try {
    lock = await download(raw(`${directory}/Chart.lock`));
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('404 ')) return new Map();
    throw error;
  }
  const dependencies =
    (yaml(lock) as { dependencies?: { name: string; version: string; repository: string }[] }).dependencies || [];
  const redis = dependencies.find(item => item.name === 'redis');
  if (!redis || !/^\d+\.\d+\.\d+$/.test(redis.version)) return new Map();
  if (redis.repository !== 'oci://registry-1.docker.io/bitnamichartssecure') {
    if (!redis.repository.startsWith('https://charts.bitnami.com/')) return new Map();
    try {
      return parameterDocs(
        await download(
          `https://raw.githubusercontent.com/bitnami/charts/redis/${redis.version}/bitnami/redis/values.yaml`,
        ),
      );
    } catch (error) {
      if (error instanceof Error && error.message.startsWith('404 ')) return new Map();
      throw error;
    }
  }
  const name = 'bitnamichartssecure/redis';
  const auth = await request(`https://auth.docker.io/token?service=registry.docker.io&scope=repository:${name}:pull`);
  const { token } = (await auth.json()) as { token: string };
  const headers = { authorization: `Bearer ${token}`, accept: 'application/vnd.oci.image.manifest.v1+json' };
  const registry = `https://registry-1.docker.io/v2/${name}`;
  const manifest = JSON.parse((await bytes(`${registry}/manifests/${redis.version}`, { headers })).toString()) as {
    layers: { mediaType: string; digest: string }[];
  };
  const layer = manifest.layers.find(item => item.mediaType === 'application/vnd.cncf.helm.chart.content.v1.tar+gzip');
  if (!layer || !/^sha256:[0-9a-f]{64}$/.test(layer.digest))
    throw new Error(`Missing Redis chart layer for ${redis.version}`);
  const content = await bytes(`${registry}/blobs/${layer.digest}`, { headers });
  if (`sha256:${createHash('sha256').update(content).digest('hex')}` !== layer.digest)
    throw new Error(`Redis chart digest mismatch for ${redis.version}`);
  const source = execFileSync('tar', ['-xOzf', '-', 'redis/values.yaml'], { input: content, encoding: 'utf8' });
  return parameterDocs(source);
}

export const chart = ({ app, repository, directory, prefix, title }: Chart) =>
  defineGenerator({
    app,
    repository,
    ...tagged(repository, prefix),
    sources: { values: `${directory}/values.yaml` },
    async convert({ values: source }, context) {
      const { raw, download } = context;
      // A chart that starts publishing its own schema is dropped here.
      const own = await download(raw(`${directory}/values.schema.json`)).then(
        () => true,
        () => false,
      );
      if (own) throw new Error(`${repository} ${directory} publishes values.schema.json`);
      const schema = values(source, `${title} Helm chart values`);
      if (app === '1password-scim-bridge') {
        describeValues(schema, await redisDocumentation(directory, context), 'redis');
        const readme = await download(raw(`${directory}/README.md`)).catch(error => {
          if (error instanceof Error && error.message.startsWith('404 ')) return '';
          throw error;
        });
        // The parent README describes an older Redis dependency. The locked chart's own docs are authoritative.
        describeValues(schema, new Map([...readmeDocs(readme)].filter(([key]) => key.startsWith('scim.'))));
        return { schemas: { values: undocumented(schema) } };
      }
      return { schemas: { values: schema } };
    },
    expect: { values: {} },
    license: 'LICENSE',
    source: ({ ref }) => `https://github.com/${repository}/tree/${ref}/${directory}`,
  });
