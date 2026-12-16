// Deterministic data: the same 240 contacts on every run, no randomness, so the DOM is reproducible.
const first = ['Ada', 'Brian', 'Chloe', 'Dev', 'Elena', 'Femi', 'Grace', 'Hiro'];
const last = ['Anand', 'Barnes', 'Chen', 'Diaz', 'Evans', 'Farah', 'Gupta', 'Haas', 'Ito', 'Jones', 'Khan', 'Lopez', 'Mbeki', 'Nair', 'Okafor'];

export const contacts = Array.from({ length: 240 }, (_, id) => ({
  id,
  name: `${first[id % first.length]} ${last[(id * 7) % last.length]}`,
}));
