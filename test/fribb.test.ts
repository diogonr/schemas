import assert from 'node:assert/strict';
import { test } from 'node:test';
import { animeList } from '../generate/fribb.ts';
import { schemastore } from '../lib/verify.ts';

test('Fribb accepts partial mappings and the distinct TMDB representations', () => {
  const list = [
    { anidb_id: 1, 'anime-planet_id': 'crest-of-the-stars', themoviedb_id: { tv: 26209 } },
    { imdb_id: ['tt0286390'], themoviedb_id: { movie: [12, 34] } },
  ];
  const valid = schemastore().compile(animeList(JSON.stringify(list)));
  assert.ok(valid(list));
  assert.equal(valid([{ themoviedb_id: { movie: 12 } }]), false);
  assert.equal(valid([{ themoviedb_id: { tv: [12] } }]), false);
});

test('Fribb refuses empty responses and changes to the upstream fields', () => {
  assert.throws(() => animeList('[]'), /nonempty array/);
  assert.throws(() => animeList('[{"new_id":1}]'), /additionalProperties/);
  assert.throws(() => animeList('[{"mal_id":"1"}]'), /integer/);
});
