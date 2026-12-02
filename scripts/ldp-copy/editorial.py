"""Hold obvious filler/source jargon and property-centred map wording for review."""
import re
from common import RUN, load, save, now
from contract import public_fields

PATTERNS={
    'source_jargon':r'\b(?:suitability tags|fact sheet|source fields?|database|public area pin)\b',
    'filler':r'\b(?:separate details from|can be compared alongside|for comparison with other (?:sheds|warehouses))\b',
    'map_origin':r'\baround (?:this|the) (?:(?:commercial|industrial|PEB|RCC|listed|rental)\s+){0,2}(?:warehouse|property|site|shed)\b',
}


def issues(output):
    result=[]
    for field,value in public_fields(output).items():
        for rule,pattern in PATTERNS.items():
            if re.search(pattern,value,re.I):
                result.append({'rule':'editorial_'+rule,'detail':f'{field}: requires editorial review for {rule.replace("_"," ")}.'})
    return result


def hold(path=None):
    path=path or RUN/'final-validation.json'; report=load(path)
    held=report.setdefault('editorial_holds',{})
    for wid,item in list(report['accepted'].items()):
        found=issues(item['output'])
        if not found: continue
        held[wid]=found
        report['records'][wid]={'accepted':False,'issues':found,'origin':item['origin']}
        del report['accepted'][wid]
        report['failed']+=1
    report['accepted_total']=len(report['accepted']); report['editorial_checked_at']=now()
    report['editorial_held_count']=len(held)
    save(path,report)
    print({'accepted_total':report['accepted_total'],'editorial_holds':len(held),'review_queue':report['failed']})


if __name__=='__main__': hold()
