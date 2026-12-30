// The full and mini lists differ only in whitespace. Check the actual records so a new field or a changed
// representation stops publication until the schema accounts for it.
import { cli, defineGenerator } from '../lib/generator.ts';
import { document } from '../lib/shape.ts';
import { github } from '../lib/upstream.ts';
import { schemastore } from '../lib/verify.ts';

const repository = 'Fribb/anime-lists';
const file = 'anime-list-full.json';

async function versions() {
  const [latest] = await github<{ sha: string; commit: { committer: { date: string } } }[]>(
    `${repository}/commits?path=${file}&per_page=1`,
  );
  const date = latest.commit.committer.date;
  return [{ version: `${date.slice(0, 10)}-${latest.sha}`, ref: latest.sha, prerelease: false }];
}

export function animeList(text: string) {
  const records: unknown = JSON.parse(text);
  if (!Array.isArray(records) || !records.length) throw new Error(`Expected a nonempty array in ${file}`);
  const number = { type: 'integer' };
  const id = (site: string) => ({ ...number, description: `${site} anime ID.` });
  const platforms = {
    type: 'object',
    additionalProperties: false,
    properties: { tvdb: number, tmdb: number },
  };
  const properties = {
    type: { type: 'string', description: 'Anime format.' },
    anidb_id: id('AniDB'),
    anilist_id: id('AniList'),
    animecountdown_id: id('AnimeCountdown'),
    animenewsnetwork_id: id('Anime News Network'),
    'anime-planet_id': { type: 'string', description: 'Anime-Planet title slug.' },
    anisearch_id: id('aniSearch'),
    imdb_id: { type: 'array', items: { type: 'string' }, description: 'IMDb title IDs.' },
    kitsu_id: id('Kitsu'),
    livechart_id: id('LiveChart'),
    mal_id: id('MyAnimeList'),
    simkl_id: id('SIMKL'),
    themoviedb_id: {
      type: 'object',
      description: 'The Movie Database series ID or list of movie IDs.',
      additionalProperties: false,
      properties: { tv: number, movie: { type: 'array', items: number } },
    },
    tvdb_id: id('TheTVDB'),
    season: { ...platforms, description: 'Season numbers on TheTVDB and TMDB.' },
    episode_offset: { ...platforms, description: 'Episode offsets on TheTVDB and TMDB.' },
  };
  const schema = document({
    title: 'Fribb AnimeLists',
    type: 'array',
    items: { type: 'object', additionalProperties: false, properties },
  });
  const valid = schemastore().compile(schema);
  if (!valid(records)) throw new Error(`Invalid ${file}: ${JSON.stringify(valid.errors?.[0])}`);

  return schema;
}

const generator = defineGenerator({
  app: 'fribb',
  repository,
  versions,
  ref: ({ version }) => version.replace(/^\d{4}-\d{2}-\d{2}-/, ''),
  sources: { list: file },
  source: 'list',
  license: 'LICENSE',
  convert: ({ list }) => ({ schemas: { 'anime-list': animeList(list) } }),
  expect: { 'anime-list': { at: '/items', keys: 16, has: ['anidb_id', 'anime-planet_id', 'themoviedb_id'] } },
});

export default generator;
if (import.meta.main) cli(generator, process.argv[2]);
