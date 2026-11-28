// The part of a tsup configuration the scope spec reads: the entry object and the copied data file.
export default {
  entry: { index: 'src/index.ts' },
  publicDir: 'src/data/countries.json',
}
