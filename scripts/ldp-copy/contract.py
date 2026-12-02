"""Strict provider output and per-tier adequacy contract."""
from common import PROMPT_VERSION, digest

def obj(properties):
    return {'type':'object','properties':properties,'required':list(properties),'additionalProperties':False}

TEXT={'type':'string'}
NULLTEXT={'type':['string','null']}
SCHEMA=obj({
 'status':{'type':'string','enum':['READY','INSUFFICIENT_EVIDENCE']},
 'about':NULLTEXT,'location':NULLTEXT,'fit':NULLTEXT,
 'faqs':{'type':'array','items':obj({'q':TEXT,'a':TEXT})},'meta':NULLTEXT,
 'claims':{'type':'array','items':obj({'target':TEXT,'text':TEXT,'fact_ids':{'type':'array','items':TEXT}})},
 'review_flags':{'type':'array','items':TEXT},
})
CHECK_SCHEMA=obj({'supported':{'type':'boolean'},'issues':{'type':'array','items':obj({'target':TEXT,'issue':TEXT})}})

def requirements(record):
    if record['bts']:
        result={'about':[90,110],'location':[40,70],'narrative':[130,180]}
    elif record['tier']=='A':
        result={'about':[120,180],'location':[40,70],'narrative':[160,250]}
    else:
        result={'about':[80,100],'location':[40,50],'narrative':[120,150]}
    result.update({'faq_count':record['expected_faq_count'], 'meta_characters':[140,155],
                   'allow_fit':record['tier']=='A' and not record['bts'] and 'suitable_for' in record['facts']})
    return result

def packet(record):
    # Do not transmit database IDs, pins, source hashes, discarded values or hidden notes.
    facts={k:{a:b for a,b in v.items() if a in ('value','label','unit','reference_range')}
           for k,v in record['facts'].items()}
    return {'tier':record['tier'],'is_bts':record['bts'],'facts':facts,
            'lead_facts':record['lead_facts'],'opening_pattern':record['opening_pattern'],
            'faq_topics':record['faq_topics'],'requirements':requirements(record)}

def facts_hash(record):
    return digest({'prompt_version':record.get('prompt_version',PROMPT_VERSION),'sheet':packet(record)})

def public_fields(output):
    fields={key:output.get(key) or '' for key in ('about','location','fit','meta')}
    for i,faq in enumerate(output.get('faqs') or []):
        for key in ('q','a'): fields[f'faqs.{i}.{key}']=faq.get(key,'')
    return fields
