"""Conservative field cleaning from the warehouse QA SOP plus December LDP exceptions.

The source SOP permits some pending/absence values as entries; LDP copy omits them.
Unrecognized values are withheld, never repaired or unit-converted into a claim.
"""
import re
from datetime import date
from decimal import Decimal, InvalidOperation

MISSING = re.compile(r'^(?:none|null|nil|n/?a|n/?w|n/?q|no|yes|y|available|apcr|as per (?:client |customer )?requirement[s]?|not (?:known|verified|specified|available)|unknown|blank|others?|[-.]+|0(?:\.0+)?)$', re.I)
PRIVATE = re.compile(r'\d{6,}|@|www|https?|\b(?:call|contact|whatsapp|phone|mobile|owner|caretaker|broker|tenant|landlord)\b|\b(?:plot|survey|door|building|house)\s*(?:no\.?|number|#)|\b(?:near|opposite|behind|beside|landmark|pincode|pin\s*code)\b|[A-Z0-9]{4}\+[A-Z0-9]{2,}|\b(?:pvt|ltd|limited|company|corporation|logistics park)\b', re.I)
UNTRUSTED = re.compile(r'\b(?:ignore|instructions?|system prompt|assistant|api.?key|password|output json|write a)\b|[<>\x00-\x08\x0b\x0c\x0e-\x1f]', re.I)
ABSENCE = re.compile(r'\b(?:no|none|not|without|absent|missing|unavailable|nil)\b', re.I)
FUTURE = re.compile(r'\b(?:will|shall|can be|could be|requirement|apcr|proposed|subject to|provided on|to be|ready to make)\b', re.I)
TYPO = re.compile(r'\b(?:acers|acer|warehosue|warehosue|tenent|availble|hyderant|tubro|polution|unkown|maZZanine|gaurd|lenght|hight)\b', re.I)
NUM = r'(?:0|[1-9]\d*)(?:\.\d+)?'
AREA_UNIT = r'(?:sq\s*ft|sqft|sft|square feet|ft2)'
TYPE = {'PEB': 'PEB', 'RCC': 'RCC', 'Shed': 'industrial shed', 'BTS': 'build-to-suit land'}
TAGS = {'PHARMA':'pharmaceutical storage', 'FMCG':'FMCG storage', 'FNB':'food and beverage storage',
        'RETAIL':'retail storage', 'ECOMMERCE':'e-commerce', 'LOGISTICS':'logistics',
        'TRANSSHIPMENT_COURIER':'transshipment and courier operations',
        'FACTORY_INDUSTRIAL':'factory and industrial use', 'KITCHEN':'kitchen use', 'DARK_STORE':'dark-store use'}
CITY_ALIASES = {'bangalore':'Bengaluru','bombay':'Mumbai','calcutta':'Kolkata','madras':'Chennai','gurgaon':'Gurugram'}


def text(value, maxlen=600):
    if not isinstance(value, str):
        return None
    value = ' '.join(value.split())
    if not value or len(value) > maxlen or MISSING.fullmatch(value) or PRIVATE.search(value) or UNTRUSTED.search(value) or TYPO.search(value):
        return None
    return value


def number(value, minimum, maximum, integer=False):
    value = str(value).strip() if value is not None else ''
    if not re.fullmatch(NUM, value):
        return None
    num = Decimal(value)
    if not minimum <= num <= maximum or (integer and num != int(num)):
        return None
    return int(num) if num == int(num) else float(num)


def place(value):
    value = text(value, 80)
    if not value or not re.fullmatch(r'[A-Za-z][A-Za-z\s/()&.-]+', value) or len(value) < 3:
        return None
    return value


def physical_text(value, pattern):
    value = text(value)
    if not value or ABSENCE.search(value) or FUTURE.search(value):
        return None
    if re.fullmatch(r'0(?:\.0+)?\s*[A-Za-z/ ]+',value): return None
    return value if re.fullmatch(pattern, value, re.I) else None


def clean_record(row, public_market_names):
    facts, excluded = {}, {}
    bts = row.get('warehouseType') == 'BTS'
    def add(key, value, label, source, numeric=None, unit=None, category='build', tier=True):
        if value is not None and value != []:
            facts[key] = {'value': value, 'label': label, 'source_field': source,
                          'category': category, 'counts_for_tier': tier}
            if numeric is not None: facts[key]['numeric'] = numeric
            if unit: facts[key]['unit'] = unit
        elif row.get(source) not in (None, '', []):
            excluded[source] = 'missing_bad_ambiguous_or_private'
    def numeric(key, source, low, high, unit, label, category='build', integer=False):
        val = number(row.get(source), low, high, integer)
        add(key, val, label, source, numeric=val, unit=unit, category=category)

    kind = TYPE.get(row.get('warehouseType'))
    add('type', kind, 'property type', 'warehouseType', category='identity', tier=not bts)
    city = place(row.get('city'))
    city = CITY_ALIASES.get(city.lower(), city) if city else None
    add('city', city, 'city', 'city', category='identity', tier=not bts)
    add('state', place(row.get('state')), 'state', 'state', category='identity', tier=not bts)
    markets = [m for m in (row.get('micromarket') or []) if place(m) and m in public_market_names]
    add('locality', markets[0] if markets else None, 'public area name', 'micromarket', category='location', tier=not bts)
    areas = row.get('totalSpaceSqft') or []
    # Values outside the SOP's unambiguous band require review. Do not silently delete an option.
    if areas and all(isinstance(v, int) and not isinstance(v, bool) and 500 <= v <= 500000 for v in areas):
        add('area_options', areas, 'separate offered size options; never add or infer divisibility', 'totalSpaceSqft',
            numeric=areas[0], unit='sq ft', category='size')
    else: excluded['totalSpaceSqft'] = 'area_options_require_review'

    if str(row.get('listing_type') or '').lower() == 'sale':
        excluded['listing_type'] = 'sale_listing_outside_rental_copy'
    else:
        raw = text(row.get('ratePerSqft'))
        rate = number(raw, 0.01 if bts else 10, 500)
        if rate is None and raw:
            match = re.fullmatch(rf'({NUM})\s+Negotiable', raw, re.I)
            rate = number(match[1], 0.01 if bts else 10, 500) if match else None
        add('rate', rate, 'asking rent per sq ft per month', 'ratePerSqft', numeric=rate, unit='₹ per sq ft', category='price')
        if raw and re.fullmatch(r'(?:GF?|FF?|SF|[1-9]F)\s*-\s*\d+(?:\.\d+)?(?:\s*,?\s*(?:GF?|FF?|SF|[1-9]F)\s*-\s*\d+(?:\.\d+)?)*', raw, re.I):
            vals = [float(x) for x in re.findall(r'-\s*(\d+(?:\.\d+)?)',raw)]
            if all((0 if bts else 10) < x <= 500 for x in vals):
                add('floor_rates', raw, 'asking monthly rates by recorded floor; ₹ per sq ft', 'ratePerSqft', category='price')

    land = physical_text(row.get('landType'), r'(?:industrial|commercial|warehouse|agricultural)(?:\s+(?:clu|converted|land))*')
    add('land_type', land, 'recorded land classification; not an operating permission', 'landType', category='location')
    numeric('approach_road', 'approachRoadWidth', 10, 200, 'ft', 'approach road width', 'location')
    power = physical_text(row.get('powerKva'), rf'{NUM}\s*(?:kva|hp)')
    add('power', power, 'recorded power; keep the supplied kVA or HP unit', 'powerKva')
    pollution = physical_text(row.get('pollutionZone'), r'(?:green|yellow|red|orange|white)')
    add('pollution_zone', pollution, 'recorded pollution zone', 'pollutionZone', category='location')
    parcel = physical_text(row.get('land_parcel_size'), rf'{NUM}\s*(?:acres?|{AREA_UNIT}|sq\s*m|sqm|hectares?)')
    add('land_parcel', parcel, 'land parcel size; preserve original units', 'land_parcel_size', category='size')
    dims = physical_text(row.get('dimensions'), rf'{NUM}\s*[x×*]\s*{NUM}\s*(?:ft|feet|m|metres?|meters?)')
    if dims and any(float(v)<=0 for v in re.findall(NUM,dims)): dims=None
    add('plot_dimensions', dims, 'plot dimensions; do not compute plot area', 'dimensions', category='size')
    setback = physical_text(row.get('setbackArea'), rf'(?:(?:front|rear|back|left|right|side|all sides)\s*[:=-]?\s*)?{NUM}\s*(?:m|meters?|metres?|ft|feet)(?:\s*[,;/&]\s*(?:(?:front|rear|back|left|right|side)\s*[:=-]?\s*)?{NUM}\s*(?:m|meters?|metres?|ft|feet))*')
    add('setbacks', setback, 'setbacks', 'setbackArea', category='location')

    if not bts:
        for key, source, lo, hi, label in [
            ('clear_height','clearHeightFt',8,50,'clear height'), ('centre_height','centreHeight',8,60,'centre height'),
            ('plinth','plinthHeightFt',0.01,6,'plinth height'), ('dock_apron','dockApronLengthFt',10,200,'dock apron length'),
            ('gate','gateSizeFt',8,60,'gate width')]:
            numeric(key, source, lo, hi, 'ft', label, 'location' if key in ('gate','dock_apron') else 'build')
        clear = facts.get('clear_height',{}).get('numeric')
        centre = facts.get('centre_height',{}).get('numeric')
        if clear and centre and centre < clear:
            for key in ('clear_height','centre_height'): facts.pop(key,None)
            excluded['heights'] = 'contradictory_height_fields'
        if kind == 'RCC' and ((clear and clear > 20) or (clear and centre and centre > clear)):
            for key in ('clear_height','centre_height'): facts.pop(key,None)
            excluded['heights'] = 'RCC_height_conflict'
        raw_docks = text(row.get('numberOfDocks'))
        docks = number(raw_docks,1,50,True)
        if docks is None and raw_docks:
            match = re.fullmatch(r'([1-9]\d?)\s+(?:expandable|extendable)',raw_docks,re.I)
            docks = number(match[1],1,50,True) if match else None
        add('docks',docks,'existing loading dock count','numberOfDocks',numeric=docks,unit='docks')
        floor = physical_text(row.get('flooringType'),r'(?:VDF|FM\s?2|RCC(?: Flooring)?|tiles|(?:conventional )?concrete|trimix|epoxy|cement|IPC)')
        add('flooring',floor,'flooring type','flooringType')
        strength = physical_text(row.get('floorStrengthPerSqm'),rf'{NUM}\s*(?:t|tonnes?|tons?)(?:\s*(?:/|per)\s*(?:sq\s*m|sqm|m2))?')
        add('floor_strength',strength,'floor load rating per sq m; preserve tonnes, do not convert','floorStrengthPerSqm')
        for key,source,label in [('builtup','builtup_area','built-up area'),('carpet','carpet_area','carpet area')]:
            numeric(key,source,500,500000,'sq ft',label,'size')
        if facts.get('builtup',{}).get('numeric',float('inf')) < facts.get('carpet',{}).get('numeric',0):
            facts.pop('builtup',None); facts.pop('carpet',None)
            excluded['builtup_carpet'] = 'carpet_exceeds_builtup'
        washrooms = physical_text(row.get('washroom_count'),r'[1-9]\d?(?:\s*[MF]\s*(?:&|,|and)\s*[1-9]\d?\s*[MF])?')
        add('washrooms',washrooms,'washroom count or recorded M/F split','washroom_count')
        docking = physical_text(row.get('dockDimension'),rf'{NUM}\s*[x×*]\s*{NUM}\s*(?:ft|feet)')
        if docking and any(not 0<float(v)<=30 for v in re.findall(NUM,docking)): docking=None
        add('dock_dimensions',docking,'dock opening dimensions','dockDimension')
        for key,source,pattern,label in [
            ('canopy','canopyType',r'(?:shutter|running|dock)(?:\s+canopy)?','canopy type'),
            ('dock_platform','dockPlatformType',r'(?:running|extended|inward|angled|cross|angled/cross)','dock platform type'),
            ('ventilation','ventilationType',r'(?:turbo|ridge|window|side louvres)(?:\s*[,/&]\s*(?:turbo|ridge|window|side louvres))*','ventilation type'),
            ('lighting','lightingDetails',rf'(?:LED(?:\s+(?:flood|tube))?\s+lights?|LED Lightings|{NUM}\s+lux)','lighting'),
            ('security','wallAndSecurityRoom',r'(?:(?:compound|boundary)\s+wall|security\s+(?:room|cabin)|CCTV|gate)(?:\s*(?:,|&|and|with|/|\+)\s*(?:(?:compound|boundary)\s+wall|security\s+(?:room|cabin)|CCTV|gate))*','boundary and security features'),
            ('docking_extras','otherDockingSpecs',r'(?:[1-9]\d?\s+)?(?:dock levellers?|dock levelers?|ramps?|loading bays?)(?:\s*(?:,|&|and)\s*(?:[1-9]\d?\s+)?(?:dock levellers?|dock levelers?|ramps?|loading bays?))*','docking extras')]:
            add(key,physical_text(row.get(source),pattern),label,source,category='extras')
        insulation = physical_text(row.get('insulationType'),rf'(?:{NUM}\s*mm\s*)?(?:PUF panels?|puff panels?|bubble(?:\s+sheet)?|glass wool|thermal insulation)')
        if str(row.get('insulationPresent')).lower() not in ('true','yes'): insulation=None
        add('insulation',insulation,'insulation material','insulationType',category='extras')
        parking = physical_text(row.get('parkingDockingSpace'),rf'(?:{NUM}\s*(?:{AREA_UNIT}|acres?)\s*(?:of\s*)?(?:open\s*)?(?:parking(?:\s+space)?(?:\s+available)?|open area)?|(?:inside the premises|side parking)|(?:[1-9]\d?\s+(?:trucks?|cars?|vehicles?)\s*(?:parking|capacity)?))')
        add('parking',parking,'recorded parking space','parkingDockingSpace',category='extras')
        # Optional prose is admitted only if the whole field describes recognizable physical extras.
        feature = rf'(?:{NUM}\s*{AREA_UNIT}\s*(?:office(?:\s+space)?|open(?:\s+parking)?\s+area|mezzanine)|(?:office(?:\s+space)?|staff quarters|security room|mezzanine)(?:\s*(?:of|:|-)\s*{NUM}\s*{AREA_UNIT})?)'
        extra = physical_text(row.get('otherSpecifications'),rf'{feature}(?:\s*(?:,|;|and|&|with)\s*{feature})*[.]?')
        add('extras',extra,'recorded additional physical features','otherSpecifications',category='extras')
        tags=[TAGS[t] for t in row.get('suitableFor') or [] if t in TAGS]
        add('suitable_for',tags,'recorded suitability tags; not certifications or permissions','suitableFor',category='fit')
        if str(row.get('status') or '').lower() in ('ready to move','under construction'):
            add('building_status',row['status'],'building status, distinct from lease availability','status',category='availability')
        if str(row.get('availability') or '').lower() in ('immediate','ready to occupy'):
            add('availability', 'ready now','recorded lease availability','availability',category='availability')
        if row.get('handoverType')=='VARIABLE' and row.get('handoverLeadUnit')=='MONTHS':
            months=number(row.get('handoverLeadValue'),1,60,True)
            add('handover_months',months,'recorded handover lead time in months','handoverLeadValue',numeric=months,unit='months',category='availability')
        # Fire safety is never inferred from a general compliance string.
        if row.get('fireNocAvailable') is True:
            add('fire_noc','available','recorded fire NOC availability; do not claim independent verification','fireNocAvailable')

    # BTS uses land facts only; identity and map facts never inflate its count.
    count = sum(f['counts_for_tier'] for f in facts.values())
    tier = ('B' if count>=5 else 'C') if bts else ('A' if count>=12 else 'B' if count>=7 else 'C')
    return {'facts':facts,'tier':tier,'bts':bts,'fact_count':count,'excluded':excluded,
            'identity_ok':all(k in facts for k in ('type','city','state')),
            'sale':str(row.get('listing_type') or '').lower()=='sale'}
