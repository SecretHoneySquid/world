// The setup interview: a few quick questions when someone enters an empty world.
// The answers become the world's style profile, which the assistant follows by default.

export const QUESTIONS = [
  {
    id: 'what',
    text: "Welcome! I'm your world assistant. What are we building today?",
    options: ['A city', 'A natural landscape', 'A castle or village', 'A space station'],
  },
  {
    id: 'style',
    text: 'What should it look like?',
    options: ['Realistic', 'Stylized, like an animated film', 'Low-poly', 'Cartoon'],
  },
  {
    id: 'size',
    text: 'How big should it be?',
    options: ['Small: one street or area', 'Medium: a neighborhood', 'Large: a whole city or region'],
  },
  {
    id: 'setting',
    text: 'Mostly outdoors, indoors, or both?',
    options: ['Outdoors', 'Indoor rooms', 'Both'],
  },
  {
    id: 'walkable',
    text: 'Should people be able to walk into the buildings?',
    options: ['Yes, all of them', 'Only some', 'No, just the outsides'],
  },
  {
    id: 'gameplay',
    text: 'Last one. How will people spend time here?',
    options: ['Explore an open world', 'Follow a path or story', 'Compete in an arena', 'Just hang out'],
  },
];

export class Interview {
  constructor(player) {
    this.player = player;
    this.index = 0;
    this.answers = {};
  }

  get current() {
    return QUESTIONS[this.index] ?? null;
  }

  /** The message that shows the current question to the player. */
  questionMessage() {
    const q = this.current;
    return { t: 'question', q: { id: q.id, text: q.text, options: q.options, index: this.index, total: QUESTIONS.length } };
  }

  /** Records an answer; returns true when the interview is complete. */
  answer(id, value) {
    if (!this.current || id !== this.current.id) return false;
    this.answers[id] = value;
    this.index++;
    return this.index >= QUESTIONS.length;
  }
}
