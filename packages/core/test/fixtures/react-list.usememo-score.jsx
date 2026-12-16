import { useMemo, useState } from 'react';
import { contacts } from './data.js';

// A stand-in for real per-row work (formatting, scoring, layout maths).
function scoreFor(name) {
  let score = 0;
  for (let i = 0; i < 60000; i++) score = (score + name.charCodeAt(i % name.length) * (i + 1)) % 9973;
  return score;
}

// PLANTED SLOWDOWN: Row is not memoised, so every keystroke in the search box re-renders every
// visible row, and every row redoes its work even though its contact has not changed.
function Row({ contact }) {
  const score = useMemo(() => scoreFor(contact.name), [contact.name]);
  return (
    <li data-id={contact.id}>
      {contact.name} <span className="score">{score}</span>
    </li>
  );
}

export default function App() {
  const [filter, setFilter] = useState('');
  const visible = contacts.filter((c) => c.name.toLowerCase().includes(filter.toLowerCase()));
  return (
    <main>
      <input name="filter" aria-label="Filter contacts" value={filter} onChange={(e) => setFilter(e.target.value)} />
      <button type="button" onClick={() => setFilter('')}>Clear</button>
      <p>{visible.length} contacts</p>
      <ul>
        {visible.map((c) => (
          <Row key={c.id} contact={c} />
        ))}
      </ul>
    </main>
  );
}
