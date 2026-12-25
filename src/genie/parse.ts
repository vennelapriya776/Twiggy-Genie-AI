/** Deterministic reading of a chat message. Safety limits come from here, not from the model. */
import { normalizeAllergens, type Diet } from '../commerce/rules.js';

export interface Constraints { avoid_allergens: string[]; diet?: Diet; max_total?: number; max_eta_min?: number }

const ALLERGEN_WORD = '(peanuts?|groundnuts?|mungfali|moongphali|tree ?nuts?|nuts?|cashews?|almonds?|walnuts?|pistachios?|dairy|milk|lactose|gluten|wheat|soy|soya|eggs?|anda|fish|shellfish|prawns?|shrimp|seafood|sesame|mustard)';
const AFTER_NEGATION = new RegExp(`\\b(?:no|without|avoid|skip|bina|allergic to|allergy to)\\s+((?:${ALLERGEN_WORD}(?:\\s*(?:,|and|or|&|aur)\\s*)?)+)`, 'gi');
const BEFORE_MARKER = new RegExp(`\\b${ALLERGEN_WORD}(?:[- ]free\\b|\\s+allerg(?:y|ic)|\\s+(?:nahi|nahin|mat)\\b)`, 'gi');

export function parseConstraints(message: string): Constraints {
  const t = message.toLowerCase().replace(/’/g, "'").replace(/,(?=\d{3}\b)/g, '');
  const found: string[] = [];
  for (const m of t.matchAll(AFTER_NEGATION)) found.push(...(m[1].match(new RegExp(ALLERGEN_WORD, 'g')) ?? []));
  for (const m of t.matchAll(BEFORE_MARKER)) found.push(m[1]);
  const avoid = normalizeAllergens(found.map((w) => (w === 'mungfali' ? 'peanut' : w)));

  let diet: Diet | undefined;
  if (/\bjain\b|no onion,? (and |or )?(no )?garlic/.test(t)) diet = 'jain';
  else if (/\b(i'?m|i am|we'?re|we are)( a)? (pure )?(veg|vegetarian)\b|\bvegetarian\b|\bpure veg\b|\bshakahari\b/.test(t) && !/non[- ]?veg/.test(t)) diet = 'veg';
  else if (/\beggetarian\b/.test(t)) diet = 'eggetarian';

  const eta = t.match(/\b(?:in|within|under|less than)\s+(\d{1,3})\s*(?:min|mins|minutes)\b/) ?? t.match(/\b(\d{1,3})\s*(?:min|mins|minutes)\b/);
  const noEta = t.replace(/\d{1,3}\s*(min|mins|minutes)\b/g, '');
  const money =
    noEta.match(/(?:under|below|less than|within|upto|up to|max(?:imum)?|budget(?: of| is)?)\s*(?:₹|rs\.?\s*|inr\s*)?(\d{2,6})/) ??
    noEta.match(/(?:₹|rs\.?\s*|inr\s*)?(\d{2,6})\s*(?:rs|rupees|₹)?\s*(?:ke andar|se kam|tak|or less|max)\b/);
  return {
    avoid_allergens: avoid,
    diet,
    max_total: money ? Number(money[1]) : undefined,
    max_eta_min: eta ? Number(eta[1]) : undefined,
  };
}

const clean = (m: string) => m.toLowerCase().replace(/’/g, "'").replace(/[!.,]+/g, ' ').replace(/\s+/g, ' ').trim();

/** Only an unqualified yes counts. "yes but make it two" is an edit, not consent. */
export const isYes = (m: string) =>
  /^(y|yes|yeah|yep|yup|sure|ok|okay|confirm(ed)?|go ahead|do it|place( the| my)? order|order it|haan|han|ha|haanji|ji haan|theek hai|thik hai|kar do|order kar do|bhej do)( (please|pls|yes|confirm|go ahead|place( the| it| order)?|order it|kar do|ji|it's fine|that's fine|i'm sure))*$/.test(clean(m));
export const isNo = (m: string) => /^(n|no|nope|nah|no thanks|don't|dont|stop|not now|wait|nahi|nahin|mat karo|rehne do)( (please|pls|thanks))?$/.test(clean(m));

const NUMBERS: Record<string, number> = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, ek: 1, teen: 3, char: 4, chaar: 4 };
export function toNumber(word: string) { return /^\d+$/.test(word) ? Number(word) : NUMBERS[word]; }
export const NUM = '(\\d{1,2}|one|two|three|four|five|six|seven|eight|nine|ten|ek|do|teen|char|chaar)';
export const numberOf = (w: string) => (w === 'do' ? 2 : toNumber(w));
