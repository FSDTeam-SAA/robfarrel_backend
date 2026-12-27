/** Turns the owner's tenant preferences into concept ids of the AI service's taxonomy. */

const RESTAURANTS = [
  'fast_casual_restaurant',
  'quick_service_restaurant',
  'full_service_restaurant',
  'pizza_restaurant',
  'coffee_shop',
  'bakery_dessert',
];

/** Wizard categories. One without an entry has no concept in the taxonomy. */
const CATEGORY_CONCEPTS: Record<string, string[]> = {
  restaurant: RESTAURANTS,
  food_beverage: RESTAURANTS,
  fitness: ['fitness_studio'],
  retail: ['apparel_boutique', 'convenience_store', 'pet_store_grooming', 'pharmacy'],
  medical_wellness: ['medical_clinic', 'dental_office', 'physical_therapy_chiro'],
  salon_beauty: ['hair_salon', 'nail_salon', 'day_spa_massage'],
  entertainment: ['bar_brewpub'],
  service: ['laundromat', 'veterinary_clinic'],
  nightclub: ['bar_brewpub'],
};

/** Words in the "business categories" answer that name one concept. */
const NAMED_CONCEPTS: [RegExp, string][] = [
  [/fast[- ]casual/, 'fast_casual_restaurant'],
  [/\bqsr\b|quick[- ]serv|fast[- ]food|\bburgers?\b/, 'quick_service_restaurant'],
  [/full[- ]service rest|fine dining|sit[- ]down|steakhouse|bistro/, 'full_service_restaurant'],
  [/pizz/, 'pizza_restaurant'],
  [/coffee|\bcaf(e|é)s?(?![a-z])|espresso/, 'coffee_shop'],
  [/baker|dessert|ice cream|pastr|do(ugh)?nuts?\b/, 'bakery_dessert'],
  [/(?<!salad |nail |juice |lash |brow |blow[- ]dry )\bbars?\b|\bpubs?\b|brewe?ry|brewpub|taproom/, 'bar_brewpub'],
  [/fitness|\bgyms?\b|yoga|pilates|crossfit/, 'fitness_studio'],
  [/\bhair|barber/, 'hair_salon'],
  [/\bnails?\b|manicure/, 'nail_salon'],
  [/\bspas?\b|massage/, 'day_spa_massage'],
  [/\bmedical|urgent care|\bdoctors?\b|physician/, 'medical_clinic'],
  [/dental|dentist|orthodon/, 'dental_office'],
  [/physical therap|physio|chiropract/, 'physical_therapy_chiro'],
  [/veterinar|\bvets?\b|animal hospital/, 'veterinary_clinic'],
  [/\bpets?\b|dog groom/, 'pet_store_grooming'],
  [/pharmac|drug ?store/, 'pharmacy'],
  [/convenience|grocer|bodega|mini[- ]?mart|\bmarkets?\b(?! (rate|rent|share|demand|value))/, 'convenience_store'],
  [/apparel|clothing|fashion|boutique(?! (fitness|gym|hotel|hair|salon|studio))/, 'apparel_boutique'],
  [/laundr/, 'laundromat'],
];
const NEGATED = /\b(no|not|non|never|avoid|exclud\w*|except|without|don'?t|nothing)\b/;

const MAX_NOTES = 2000;
/** The wizard appends building facts here; they already travel in fields of their own. */
const SYSTEM_NOTES_MARKER = '[Property system notes]';

const text = (value: unknown) => (typeof value === 'string' ? value.trim() : '');
const list = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((item) => typeof item === 'string' && item.trim()) : [];
const key = (value: string) =>
  value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
const conceptsOf = (categories: string[]) => [
  ...new Set(categories.flatMap((category) => CATEGORY_CONCEPTS[key(category)] ?? [])),
];

/** "Coffee or pizza, no bars" -> coffee_shop, pizza_restaurant */
export function namedConcepts(answer: string): string[] {
  const wanted = answer
    .toLowerCase()
    .replace(/’/g, "'")
    .split(/[,.;\n]|\bbut\b/)
    .filter((part) => !NEGATED.test(part))
    .join(' , ');
  return NAMED_CONCEPTS.filter(([pattern]) => pattern.test(wanted)).map(([, id]) => id);
}

/** Preference fields of the AI `project`; empty ones are left out. */
export function tenantPreferences(analysis: any): Record<string, any> {
  const lease = analysis?.lease_terms ?? {};
  const preferences = analysis?.analysis_preferences ?? {};
  const unwanted = list(lease.excluded_categories);
  const excluded = conceptsOf(unwanted);
  const allowed = (ids: string[]) => ids.filter((id) => !excluded.includes(id));
  const businesses = text(preferences.business_categories);
  const quality = text(preferences.preferred_tenant_quality);

  const priority = allowed(namedConcepts(businesses));
  const preferred = allowed(conceptsOf(list(lease.preferred_categories)));
  const notes = [
    businesses && `Businesses the owner has in mind: ${businesses}`,
    quality && key(quality) !== 'no_preference' && `Preferred tenants: ${quality}`,
    unwanted.length > 0 && `Not wanted: ${unwanted.join(', ')}`,
    text(preferences.ai_instructions).split(SYSTEM_NOTES_MARKER)[0].trim(),
  ]
    .filter(Boolean)
    .join('\n')
    .slice(0, MAX_NOTES);

  return {
    priority_concept_ids: priority.length ? priority : undefined,
    preferred_concept_ids: preferred.length ? preferred : undefined,
    excluded_concept_ids: excluded.length ? excluded : undefined,
    owner_notes: notes || undefined,
  };
}
