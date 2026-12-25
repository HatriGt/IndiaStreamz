const test = require('node:test');
const assert = require('node:assert/strict');
const TMDBClient = require('../src/integrations/tmdb-client');

const tmdb = new TMDBClient('test-key');
const movie = (title, year, extra = {}) => ({ id: title + year, title, original_title: title, release_date: `${year}-01-01`, popularity: 5, ...extra });
const show = (name, year, extra = {}) => ({ id: name + year, name, original_name: name, first_air_date: `${year}-01-01`, popularity: 5, ...extra });

test('exact title and year match', () => {
  const r = tmdb.findBestMatch([movie('Fallen', 2016), movie('Fall', 2022)], 'Fall', 2022);
  assert.equal(r.title, 'Fall');
});

test('non-Latin titles do not match everything', () => {
  // Used to normalise to "" (or a fragment) and count as "contained".
  const concert = show('西野カナ TOUR 2026 “HEART BEAT”', 2026, { original_name: '西野カナ TOUR 2026 “HEART BEAT”', popularity: 300 });
  assert.equal(tmdb.findBestTVMatch([concert], 'Heart Beat', 2026), null);
  assert.equal(tmdb.findBestMatch([movie('விக்ரம்', 2022)], 'Vikram', 2022), null);
});

test('short titles inside long ones are not matches', () => {
  assert.equal(tmdb.findBestMatch([movie('Fall', 2022)], 'Fallen Angels The Return', 2022), null);
});

test('a year far off rejects an otherwise matching title', () => {
  assert.equal(tmdb.findBestMatch([movie('Hope', 1999)], 'Hope', 2026), null);
  assert.equal(tmdb.findBestMatch([movie('Hope', 2025)], 'Hope', 2026).title, 'Hope');
});

test('weak results are no longer used anyway', () => {
  assert.equal(tmdb.findBestMatch([movie('Completely Different Film', 2026, { popularity: 900 })], 'Sathyavan Savithri', 2026), null);
});

test('alternate names and original titles can match', () => {
  const r = tmdb.findBestMatch([movie('Mookuthi Amman 2', 2026)], ['Mahasakthi', 'Mookuthi Amman 2'], 2026);
  assert.equal(r.title, 'Mookuthi Amman 2');
  const dub = movie('The Roundup', 2022, { original_title: '범죄도시2' });
  assert.equal(tmdb.findBestMatch([dub], 'The Roundup', 2022).title, 'The Roundup');
  assert.equal(tmdb.findBestMatch([movie('Salaam-e-Ishq', 2007)], 'Salaam E Ishq', 2006).title, 'Salaam-e-Ishq');
});

test('without a year, an exact title still matches', () => {
  assert.equal(tmdb.findBestTVMatch([show('Emily in Paris', 2020)], 'Emily in Paris', null).name, 'Emily in Paris');
});
