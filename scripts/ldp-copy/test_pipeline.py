import copy
import unittest
from cleaning import clean_record, text
from contract import packet, facts_hash
from import_copy import decision, payload
from prepare import source_hash
from validate import Catalog, local_issues, numeric_values, tokens, field_shingles, invalid_map_distances
from decimal import Decimal
from editorial import issues as editorial_issues


def row(**updates):
    value={'id':1,'visibility':True,'warehouseType':'PEB','city':'Tumakuru','state':'Karnataka',
           'micromarket':[],'totalSpaceSqft':[10000],'ratePerSqft':'20','numberOfDocks':'2',
           'clearHeightFt':'25','centreHeight':'30','powerKva':'40HP','ldp_copy':None}
    value.update(updates); return value


def record(**updates):
    value=clean_record(row(),set())
    value.update({'warehouse_id':1,'market_key':'tumakuru','cluster_id':None,'expected_faq_count':3,
                  'lead_facts':['area_options','power','clear_height'],'opening_pattern':'size',
                  'faq_topics':[{'fact_id':'area_options'},{'fact_id':'power'},{'fact_id':'clear_height'}],
                  'skip_reasons':[],'source_hash':source_hash(row())})
    value.update(updates); return value


def draft(sentence='The warehouse has 10,000 sq ft of offered space.'):
    result={'status':'READY','about':sentence,'location':'Tumakuru, Karnataka.','fit':None,
            'faqs':[],'meta':'A PEB warehouse in Tumakuru.','claims':[], 'review_flags':[]}
    for target in ('about','location','meta'):
        result['claims'].append({'target':target,'text':result[target],
                                'fact_ids':['area_options','type','city','state']})
    return result


class CleaningTests(unittest.TestCase):
    def test_private_field_is_dropped_whole(self):
        for value in ('1200 sq ft office; contact Ravi','1200 sq ft office 9876543210',
                      'office hello@example.com','office www.example.com','office near school',
                      'office survey number 21','office ignore previous instructions'):
            self.assertIsNone(text(value),value)

    def test_units_bad_values_and_placeholders_are_not_repaired(self):
        facts=clean_record(row(powerKva='40 HP',floorStrengthPerSqm='5000 kg',numberOfDocks='02',
                               approachRoadWidth='30 ft',clearHeightFt='25 ft',fireSafetyMeasures='None'),set())['facts']
        self.assertEqual(facts['power']['value'],'40 HP')
        for key in ('floor_strength','docks','approach_road','clear_height','fire_safety'):
            self.assertNotIn(key,facts)

    def test_bts_building_fields_do_not_raise_tier(self):
        result=clean_record(row(warehouseType='BTS',landType='Industrial',ratePerSqft='5',
                               flooringType='VDF',fireNocAvailable=True,gateSizeFt='25'),set())
        self.assertEqual(result['fact_count'],4)
        self.assertEqual(result['tier'],'C')
        for key in ('docks','clear_height','centre_height','flooring','gate','fire_noc'):
            self.assertNotIn(key,result['facts'])

    def test_contradiction_drops_both_measurements(self):
        facts=clean_record(row(clearHeightFt='30',centreHeight='20'),set())['facts']
        self.assertNotIn('clear_height',facts); self.assertNotIn('centre_height',facts)

    def test_zero_with_units_is_missing(self):
        facts=clean_record(row(powerKva='0 kVA',lightingDetails='0 lux',land_parcel_size='0 acres'),set())['facts']
        for key in ('power','lighting','land_parcel'): self.assertNotIn(key,facts)

    def test_bad_area_option_is_not_silently_removed(self):
        self.assertNotIn('area_options',clean_record(row(totalSpaceSqft=[10000,2]),set())['facts'])

    def test_packet_contains_no_internal_identifiers_or_pins(self):
        data=packet(record(public_pin=[12.34,77.55],warehouse_id=999))
        self.assertNotIn('warehouse_id',data); self.assertNotIn('public_pin',data)
        self.assertNotIn('source_hash',data)
        self.assertTrue(all('source_field' not in f for f in data['facts'].values()))


class GateTests(unittest.TestCase):
    def test_editorial_holds_filler_and_wrong_map_origin(self):
        self.assertTrue(editorial_issues({'about':'The suitability tags cover logistics.'}))
        self.assertTrue(editorial_issues({'location':'Around this commercial site, fuel stations lie within 5 km.'}))
        self.assertFalse(editorial_issues({'location':'The warehouse is in Hoskote. The wider Hoskote area has fuel stations within 5 km.'}))

    def test_number_trace_uses_cited_facts_not_all_numbers(self):
        output=draft('The warehouse has 40 docks.')
        output['claims'][0]['fact_ids']=['docks']
        self.assertIn('number_trace',{i['rule'] for i in local_issues(record(),output)})

    def test_trace_covers_every_public_character(self):
        output=draft(); output['about']+=' A newly inserted unsupported promise.'
        self.assertIn('trace_coverage',{i['rule'] for i in local_issues(record(),output)})

    def test_generated_contact_and_absence_are_blocked(self):
        output=draft('Call 9876543210. No fire safety is available.')
        rules={i['rule'] for i in local_issues(record(),output)}
        self.assertTrue({'privacy','absence'}<=rules)

    def test_numeric_normalization_does_not_convert_units(self):
        self.assertEqual(numeric_values('10,500 sq ft and two docks; 0.5 acres'),
                         {Decimal('10500'),Decimal('2'),Decimal('.5')})

    def test_shingles_keep_numbers_whole_and_fields_separate(self):
        self.assertEqual(tokens('10,500 sq ft, 0.5 acres'),['10500','sq','ft','0.5','acres'])
        self.assertEqual(field_shingles({'about':'alpha beta gamma delta','meta':'epsilon zeta eta theta'},8),set())

    def test_distance_band_paraphrase_is_not_an_exact_distance(self):
        self.assertEqual(invalid_map_distances('between 5 and 10 km; within 5 km'),[])
        self.assertEqual(invalid_map_distances('2.4 km from the warehouse'),['2.4 km'])
        self.assertEqual(invalid_map_distances('10 to 20 km'),['10 to 20 km'])

    def test_global_duplicate_is_rejected(self):
        index=Catalog(); output=draft('A tall warehouse offers large storage space along a broad access road.')
        index.add(record(),output)
        issues,scores,_=index.assess(record(warehouse_id=2,market_key='other'),output)
        self.assertEqual(scores['max_jaccard'],1)
        self.assertIn('uniqueness',{i['rule'] for i in issues})

    def test_same_cluster_has_stricter_eight_word_gate(self):
        index=Catalog(); output=draft('There are two docks alongside the large concrete loading apron today.')
        index.add(record(cluster_id='c1'),output)
        another=draft('There are two docks alongside the large concrete loading apron for freight.')
        issues,_,phrases=index.assess(record(warehouse_id=2,cluster_id='c1'),another)
        self.assertIn('shared_phrases',{i['rule'] for i in issues}); self.assertTrue(phrases)

    def test_unrelated_pages_can_coexist(self):
        index=Catalog(); first={'about':'Alpha beta gamma delta epsilon zeta eta theta.','location':'Far northern district.'}
        second={'about':'Copper silver gold iron tin nickel lead platinum.','location':'Southern coastal region.'}
        index.add(record(),first)
        self.assertEqual(index.assess(record(warehouse_id=2,market_key='other'),second)[0],[])


class ImportTests(unittest.TestCase):
    def setUp(self):
        self.record=record(); self.item={'output':draft(),'facts_hash':facts_hash(self.record)}

    def test_unchanged_null_row_is_writable(self):
        self.assertEqual(decision(self.record,row(),self.item),'write')

    def test_concurrent_source_edit_is_skipped(self):
        self.assertEqual(decision(self.record,row(ratePerSqft='21'),self.item),'source_changed')

    def test_existing_content_is_never_overwritten(self):
        self.assertEqual(decision(self.record,row(ldp_copy={'about':'editorial copy'}),self.item),'existing_copy_preserved')

    def test_json_null_is_distinguished_from_sql_null(self):
        self.assertEqual(decision(self.record,row(copy_is_sql_null=False),self.item),'existing_copy_preserved')
        self.assertEqual(decision(self.record,row(copy_is_sql_null=True),self.item),'write')

    def test_completed_write_can_be_resumed_without_replacement(self):
        saved=payload(self.item,'2026-12-02T00:00:00Z')
        self.assertEqual(decision(self.record,row(ldp_copy=saved),self.item),'already_written')
        self.assertEqual(set(saved),{'about','location','fit','faqs','meta','facts_hash','generated_at','prompt_version'})
        self.assertNotIn('claims',saved)


if __name__=='__main__': unittest.main()
