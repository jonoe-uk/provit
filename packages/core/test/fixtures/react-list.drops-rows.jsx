import { memo, useState } from 'react';
import { contacts } from './data.js';

// A stand-in for real per-row work (formatting, scoring, layout maths).
function scoreFor(name) {
  let score = 0;
  for (let i = 0; i < 60000; i++) score = (score + name.charCodeAt(i % name.length) * (i + 1)) % 9973;
  return score;
}

const Row = memo(function Row({ contact }) {
  const score = scoreFor(contact.name);
  return (
    <li data-id={contact.id}>
      {contact.name} <span className="score">{score}</span>
    </li>
  );
});

export default function App() {
  const [filter, setFilter] = useState('');
  const visible = contacts.filter((c) => c.name.toLowerCase().includes(filter.toLowerCase())).slice(0, 20);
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
