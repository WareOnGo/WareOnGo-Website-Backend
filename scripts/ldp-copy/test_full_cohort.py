import unittest
from full_cohort import VERSION, content_hash, fact_sheet, issues, numeric_values, write_action
from test_pipeline import record, row


def fixture():
    r = record()
    r['sheet'] = fact_sheet(r)
    output = {
        'about': 'This PEB warehouse in Tumakuru offers 10,000 sq ft.',
        'location': 'The warehouse is in Tumakuru, Karnataka.', 'fit': None,
        'meta': '10,000 sq ft PEB warehouse in Tumakuru, Karnataka.',
        'faqs': [
            {'q': 'What area is offered?', 'a': 'The offered area is 10,000 sq ft.'},
            {'q': 'What power is specified?', 'a': 'Power is specified as 40HP.'},
            {'q': 'What is the clear height?', 'a': 'The clear height is 25 ft.'},
        ],
        'evidence': [
            {'target': k, 'fact_ids': ['type', 'city', 'state', 'area_options']}
            for k in ('about', 'location', 'meta')
        ] + [{'target': f'faqs.{i}.{k}', 'fact_ids': [key]}
             for i, key in enumerate(('area_options', 'power', 'clear_height'))
             for k in ('q', 'a')],
    }
    value = {k: output[k] for k in ('about', 'location', 'fit', 'faqs', 'meta')}
    value.update(facts_hash=content_hash(r['sheet']), prompt_version=VERSION)
    return r, output, value


class ConciseCopyTests(unittest.TestCase):
    def test_numeric_facts_stay_separate_from_json_array_delimiters(self):
        self.assertEqual(numeric_values([[100000], 18, 6, '5 tonnes/sq m']),
                         numeric_values('1,00,000 sq ft at 18 with 6 docks and 5 tonnes/sq m'))

    def test_short_factual_copy_and_metadata_are_accepted(self):
        r, output, _ = fixture()
        self.assertEqual(issues(r, output), [])

    def test_counts_of_size_options_are_allowed_but_summed_area_is_not(self):
        r, output, _ = fixture()
        r['sheet']['facts']['area_options']['value'] = [10000, 10000, 20000]
        output['about'] = 'There are 3 separate size options, including 2 of 10,000 sq ft.'
        self.assertEqual(issues(r, output), [])
        output['about'] = 'The warehouse has 40,000 sq ft.'
        self.assertIn('about:unsupported_number', issues(r, output))

    def test_blank_markup_unknown_numbers_and_missing_evidence_are_rejected(self):
        for text, reason in [('', 'empty'), ('<b>Warehouse</b>', 'markup_or_contact'),
                             ('The warehouse has 900 docks.', 'unsupported_number')]:
            r, output, _ = fixture()
            output['about'] = text
            self.assertIn('about:' + reason, issues(r, output))
        r, output, _ = fixture()
        output['evidence'] = output['evidence'][1:]
        self.assertIn('about:missing_evidence', issues(r, output))

    def test_no_private_pins_or_stale_market_comparisons_in_prompt(self):
        r = record(public_pin=[12.34, 77.55])
        r['facts']['other_live_listings'] = {'value': 100}
        r['facts']['map_road_band'] = {'value': 'within 5 km'}
        sheet = fact_sheet(r)
        self.assertNotIn('public_pin', sheet)
        self.assertNotIn('warehouse_id', sheet)
        self.assertNotIn('other_live_listings', sheet['facts'])
        self.assertNotIn('map_road_band', sheet['facts'])

    def test_safe_write_and_idempotent_resume_ignore_only_timestamp(self):
        r, _, value = fixture()
        current = row(copy_is_sql_null=True)
        self.assertEqual(write_action(r, current, value), 'write')
        current['ldp_copy'] = {**value, 'generated_at': 'earlier timestamp'}
        current['copy_is_sql_null'] = False
        self.assertEqual(write_action(r, current, value), 'already_written')

    def test_concurrent_source_and_editorial_changes_are_preserved(self):
        r, _, value = fixture()
        for current in [row(ratePerSqft='99', copy_is_sql_null=True),
                        row(ldp_copy={'about': 'Editorial copy'}, copy_is_sql_null=False),
                        row(ldp_copy=[], copy_is_sql_null=False),
                        row(copy_is_sql_null=False)]:
            with self.assertRaises(RuntimeError):
                write_action(r, current, value)

    def test_fit_requires_a_supplied_suitability_fact(self):
        r, output, _ = fixture()
        output['fit'] = 'Suitable for pharmaceutical storage.'
        self.assertIn('unsupported_fit', issues(r, output))


if __name__ == '__main__':
    unittest.main()
