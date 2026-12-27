import { mapPropertyAnalysisToProject } from './project-mapper.util';
import { namedConcepts, tenantPreferences } from './tenant-preferences.util';

describe('namedConcepts', () => {
  it.each([
    ['High foot-traffic experiential retail or chef-driven fast casual', ['fast_casual_restaurant']],
    ['Coffee or pizza, no bars', ['pizza_restaurant', 'coffee_shop']],
    ['Fresh market and café', ['coffee_shop', 'convenience_store']],
    ['Boutique fitness with a juice bar', ['fitness_studio']],
    ['Anything at market rent', []],
    ['Avoid nail salons. Dentist is fine', ['dental_office']],
    ['', []],
  ])('reads %s', (answer, expected) => {
    expect(namedConcepts(answer)).toEqual(expected);
  });
});

describe('tenantPreferences', () => {
  it('maps categories, lets an exclusion win and passes the wishes on as notes', () => {
    const result = tenantPreferences({
      lease_terms: {
        preferred_categories: ['Fitness', 'Entertainment', 'Others'],
        excluded_categories: ['Nightclub', 'Dollar Store'],
        landlord_notes: 'Would accept 10% less rent.',
      },
      analysis_preferences: {
        business_categories: 'Yoga',
        preferred_tenant_quality: 'Regional Multi-Unit Operators',
        ai_instructions: 'Maximize the patio.\n\n[Property system notes] HVAC tonnage: 5.',
      },
    });
    expect(result).toMatchObject({
      priority_concept_ids: ['fitness_studio'],
      preferred_concept_ids: ['fitness_studio'],
      excluded_concept_ids: ['bar_brewpub'],
    });
    expect(result.owner_notes).toContain('Not wanted: Nightclub, Dollar Store');
    expect(result.owner_notes).toContain('Regional Multi-Unit Operators');
    expect(result.owner_notes).toContain('Maximize the patio.');
    expect(result.owner_notes).not.toContain('HVAC');
    // The report can be shared, so the landlord's private notes never reach the AI.
    expect(result.owner_notes).not.toContain('less rent');
  });

  it('adds nothing to the project without preferences', () => {
    const project = mapPropertyAnalysisToProject({
      lease_terms: { preferred_categories: [], excluded_categories: [] },
      analysis_preferences: { preferred_tenant_quality: 'No Preference' },
    });
    expect(project).toEqual({});
  });
});
