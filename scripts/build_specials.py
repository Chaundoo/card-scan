"""Builds index/specials.json: stamped and special printings that the TCGdex catalog doesn't list.

TCGplayer files these under their own sets, e.g.
  League & Championship Cards  "Blaziken - 14/111 (National Championships) [Staff]"
  World Championship Decks     "Rayquaza ex (Delta Species) - 2007 (Tom Roos)"   (number 97/101)
  Miscellaneous Cards & Products "Snorlax - 80/106 (Build-a-Bear Workshop Exclusive)"
  Prize Pack Series, Deck Exclusives, Professor Program, Trick or Trade, Alternate Art Promos…
The data comes from tcgcsv.com (a free daily copy of TCGplayer's catalog and prices), which the
site can't read from a phone directly (no CORS), so a GitHub job saves the slice the site needs.

Output: {"built": "...", "cards": [[productId, baseName, label, number], ...]}

It also writes index/tcgp/: every English Pokémon single on TCGplayer, split into small files by the first two
letters of the card name (index/tcgp/ra.json holds Rayquaza…), plus index/tcgp/groups.json (set names).
The site uses them when the TCGdex catalog has no TCGplayer link for a card (Dialga LV.X DP17, Rayquaza ex δ 97/101),
so it can open the right TCGplayer page instead of a search. Rows: [productId, name, number, groupId].
No prices: the site reads live TCGplayer and eBay comps, and leaving them out keeps the file small on show data.

And index/sealed/en.json + index/sealed/ja.json: every sealed product TCGplayer sells (booster boxes, ETBs, packs, tins,
collections, bundles, cases…) for the Sealed tab's search, English from the Pokémon line and Japanese from Pokémon Japan.
Format: {"built": "...", "groups": {groupId: setName}, "items": [[productId, name, groupId], ...]}.

And index/tcgj/: every Japanese single on TCGplayer (their Pokémon Japan line, 1996 to now, promos and decks included), with
English names. This is the site's main list of Japanese cards: scripts/build_index.py fingerprints their pictures, and the
Scan tab searches them. Files: groups.json {groupId: [set name, set code, year, printed total]}, <xx>.json by the first two
letters of the Pokémon (or of the card name for trainers), g<groupId>.json by set. Rows: [productId, name, number, groupId] (+ 0 when TCGplayer has no picture).
A product counts as sealed when TCGplayer gives it no card number (singles always have one), minus code cards and energies.
"""
import json, re, time, os, unicodedata, requests

ROOT = 'https://tcgcsv.com/tcgplayer/'
BASE = ROOT + '3/'
KEEP = re.compile(r'league|championship|miscellaneous|deck exclusive|prize pack|alternate art|professor|trick or trade|'
                  r'countdown|player placement|best of', re.I)
SHORT = [(r'world championship', 'World Championship Deck'), (r'league', 'League & Championship'),
         (r'miscellaneous', 'Misc. promo'), (r'deck exclusive', 'Deck exclusive'), (r'prize pack', 'Prize Pack'),
         (r'alternate art', 'Alternate art promo'), (r'professor', 'Professor Program'), (r'trick or trade', 'Trick or Trade'),
         (r'countdown', 'Countdown Calendar'), (r'player placement', 'Player placement promo'), (r'best of', 'Best of promo')]
S = requests.Session(); S.headers['User-Agent'] = 'chaundoo-card-scan-specials (github.com/Chaundoo/card-scan)'


def get(path, base=None):
    for i in range(5):
        try:
            r = S.get((BASE if base is None else base) + path, timeout=40); r.raise_for_status(); return r.json()
        except Exception as e:
            if i == 4: print('  fail', path, e); return None
            time.sleep(3 * (i + 1))


def short(group):
    for rx, s in SHORT:
        if re.search(rx, group, re.I): return s
    return group


def parse(name, group):
    """-> (baseName, label) or None"""
    n = re.sub(r'\s+', ' ', name).strip()
    # World Championship Decks: "Rayquaza ex (Delta Species) - 2007 (Tom Roos)", "Blaziken - 2004 (Chris Fulop)"
    m = re.match(r'^(.*?)\s+-\s+((?:19|20)\d\d)\s*\(([^)]+)\)\s*$', n)
    if m:
        return m.group(1), 'World Championships ' + m.group(2) + ' deck (' + m.group(3) + ')'
    # everything else: "Name - 14/111 (Tag) [Tag]" or "Name (Tag)"
    base = n.split(' - ')[0]
    tags = re.findall(r'[(\[]([^)\]]+)[)\]]', n[len(base):])
    btags = re.findall(r'[(\[]([^)\]]+)[)\]]', base)
    # keep Pokémon-name parts like "(Delta Species)" in the base name; other tags in the base go to the label
    for t in btags:
        if not re.search(r'delta species|^\d+$', t, re.I):
            tags.insert(0, t); base = base.replace('(' + t + ')', '').replace('[' + t + ']', '')
    base = re.sub(r'\s+', ' ', base).strip()
    g = short(group)
    label = ' · '.join(t.strip() for t in tags if t.strip())
    if g == 'Prize Pack': label = 'Prize Pack (Play! Pokémon stamp)' + (' · ' + label if label else '')
    elif not label: label = g
    return base, label


def tkey(name):
    """Card name -> lookup key. Must match tcgKey() in index.html."""
    n = name.split(' - ')[0]
    n = re.sub(r'\(delta species\)|δ|\bdelta\b|\blv\.?\s?x\b|[★☆]|\s+star$', ' ', n, flags=re.I)
    n = re.sub(r'[(\[][^)\]]*[)\]]', ' ', n)
    n = unicodedata.normalize('NFD', n.lower())
    return re.sub(r'[^a-z0-9]', '', ''.join(ch for ch in n if not unicodedata.combining(ch)))


NOT_SEALED = re.compile(r'\bcode card\b|^code\b|online code|^(basic\s+)?[a-z]+\s+energy$|^energy\b.*\benergy$', re.I)


CARD_FIELDS = {'Number', 'Rarity', 'HP', 'Card Type', 'CardType', 'Stage', 'Attack 1', 'Weakness', 'RetreatCost', 'Retreat Cost'}


def sealed_row(p, gid):
    """[productId, name, groupId] for a sealed product, else None. Called only for products with no card number."""
    name = re.sub(r'\s+', ' ', p.get('name') or '').strip()
    if not name or NOT_SEALED.search(name): return None
    # old Japanese cards (and a few English promos) have no number on TCGplayer, but singles still carry card fields
    if any(e.get('name') in CARD_FIELDS and e.get('value') for e in p.get('extendedData') or []): return None
    return [p['productId'], name, gid]


def save_sealed(lang, gmap, rows):
    if len(rows) < 100: print(f'sealed {lang}: only {len(rows)} products, keeping the old file'); return
    os.makedirs('index/sealed', exist_ok=True)
    used = {r[2] for r in rows}
    json.dump({'built': time.strftime('%Y-%m-%dT%H%M'), 'groups': {str(k): v for k, v in gmap.items() if k in used}, 'items': rows},
              open(f'index/sealed/{lang}.json', 'w'), ensure_ascii=False, separators=(',', ':'))
    print(f'sealed {lang}:', len(rows), 'products')


def flat(name):
    """letters and digits only, lower case. Must match tjFlat() in index.html."""
    n = unicodedata.normalize('NFD', name.replace('♀', 'f').replace('♂', 'm').lower())
    return re.sub(r'[^a-z0-9]', '', ''.join(ch for ch in n if not unicodedata.combining(ch)))


def tj_base(name):
    """"Hoopa EX - 087/081 (Mirror Holofoil)" -> ("Hoopa EX", ["Mirror Holofoil"]). Must match tjParse() in index.html."""
    n = re.sub(r'\s+-\s+[A-Za-z-]*\d+[A-Za-z]*(/[\w+-]+)?(?=\s|$)', '', name)
    tags = [t.strip() for t in re.findall(r'[(\[]([^)\]]+)[)\]]', n) if not re.search(r'delta species', t, re.I)]
    b = re.sub(r'[(\[](?![^)\]]*delta species)[^)\]]*[)\]]', ' ', n, flags=re.I)
    return re.sub(r'\s+', ' ', b).strip(), tags


SPECIES = sorted({flat(v) for v in json.load(open('ja_names.json')).values()}, key=lambda x: (-len(x), x))


def species_in(name):
    """Pokémon named on the card, longest names first (Mewtwo isn't Mew). Must match tjSpecies() in index.html."""
    k, out = flat(tj_base(name)[0]), []
    for sp in SPECIES:
        if sp in k: out.append(sp); k = k.replace(sp, '|')
    return out


def save_tcgj(ginfo, rows):
    if len(rows) < 5000: print(f'tcgj: only {len(rows)} cards, keeping the old files'); return
    os.makedirs('index/tcgj', exist_ok=True)
    for f in os.listdir('index/tcgj'): os.remove(os.path.join('index/tcgj', f))
    shards, by_set, groups = {}, {}, {}
    for r in rows:
        by_set.setdefault(r[3], []).append(r)
        for k in {(sp or 'zz')[:2] for sp in species_in(r[1])} or {(flat(tj_base(r[1])[0]) or 'zz')[:2]}:
            shards.setdefault(k, []).append(r)
    for gid, rs in by_set.items():
        tot = {}
        for r in rs:
            t = r[2].split('/')[1] if '/' in r[2] else ''
            if t: tot[t] = tot.get(t, 0) + 1
        g = ginfo[gid]
        groups[str(gid)] = [g['name'], g.get('abbreviation') or '', int((g.get('publishedOn') or '0')[:4]), max(tot, key=tot.get) if tot else '']
    def dump(name, x): json.dump(x, open(f'index/tcgj/{name}.json', 'w'), ensure_ascii=False, separators=(',', ':'))
    for k, rs in shards.items(): dump(k, rs)
    for gid, rs in by_set.items(): dump(f'g{gid}', rs)
    dump('groups', groups)
    print('tcgj', len(rows), 'cards,', len(by_set), 'sets,', len(shards), 'name files; no number:', sum(not r[2] for r in rows))


def build_sealed_ja():
    """Japanese sealed products and singles (TCGplayer's Pokémon Japan line)."""
    cats = get('categories', ROOT)
    cat = next((c['categoryId'] for c in (cats or {}).get('results', []) if re.search(r'pok[eé]mon\s+japan', c.get('name', '') + ' ' + c.get('displayName', ''), re.I)), 85)
    base = f'{ROOT}{cat}/'
    groups = get('groups', base)
    if not groups: print('sealed ja: groups unavailable'); return
    gmap, rows, singles, ginfo = {}, [], [], {}
    for g in groups['results']:
        prods = get(f"{g['groupId']}/products", base)
        if not prods: continue
        gmap[g['groupId']] = g['name']; ginfo[g['groupId']] = g
        for p in prods['results']:
            ext = p.get('extendedData') or []
            num = next((e['value'] for e in ext if e.get('name') == 'Number' and e.get('value')), '')
            # old cards have no printed number, but singles still carry card fields (HP, card type…)
            if num or any(e.get('name') in CARD_FIELDS and e.get('value') for e in ext):
                name = re.sub(r'\s+', ' ', p.get('name') or '').strip()
                if name and not re.search(r'jumbo|oversize', name, re.I):
                    singles.append([p['productId'], name, re.sub(r'\s', '', num), g['groupId']] + ([] if p.get('imageCount', 1) else [0]))  # 0 = no picture there
                continue
            r = sealed_row(p, g['groupId'])
            if r: rows.append(r)
        time.sleep(0.2)
    save_sealed('ja', gmap, rows)
    save_tcgj(ginfo, singles)


def build_tcgp(groups):
    """All English singles, sharded by name so the phone loads a few KB per card. Sealed products go to index/sealed/en.json."""
    shards, gmap, sealed = {}, {}, []
    for g in groups:
        prods = get(f"{g['groupId']}/products")
        if not prods: continue
        gmap[g['groupId']] = g['name']
        for p in prods['results']:
            num = next((e['value'] for e in p.get('extendedData') or [] if e.get('name') == 'Number'), None)
            if not num:
                r = sealed_row(p, g['groupId'])
                if r: sealed.append(r)
                continue
            k = tkey(p['name'])
            if len(k) < 2: continue
            shards.setdefault(k[:2], []).append([p['productId'], p['name'], num.strip(), g['groupId']])
        time.sleep(0.2)
    save_sealed('en', gmap, sealed)
    if len(shards) < 50: raise SystemExit('tcgp: too few products, keeping the old files')
    os.makedirs('index/tcgp', exist_ok=True)
    for f in os.listdir('index/tcgp'): os.remove(os.path.join('index/tcgp', f))
    for k, rows in shards.items():
        json.dump(rows, open(f'index/tcgp/{k}.json', 'w'), ensure_ascii=False, separators=(',', ':'))
    json.dump(gmap, open('index/tcgp/groups.json', 'w'), ensure_ascii=False, separators=(',', ':'))
    print('tcgp', sum(len(r) for r in shards.values()), 'cards in', len(shards), 'files')


def main():
    groups = get('groups')
    if not groups: raise SystemExit('tcgcsv groups unavailable')
    build_tcgp(groups['results'])
    try: build_sealed_ja()
    except Exception as e: print('sealed ja failed', e)
    keep = [g for g in groups['results'] if KEEP.search(g['name'])]
    print('groups', [g['name'] for g in keep])
    out = []
    for g in keep:
        prods = get(f"{g['groupId']}/products")
        if not prods: continue
        n = 0
        for p in prods['results']:
            num = next((e['value'] for e in p.get('extendedData') or [] if e.get('name') == 'Number'), None)
            if not num: continue  # sealed products, code cards…
            r = parse(p['name'], g['name'])
            if not r or not r[0]: continue
            out.append([p['productId'], r[0], r[1], num.strip()]); n += 1
        print(f"  {g['name']}: {n}")
        time.sleep(0.3)
    os.makedirs('index', exist_ok=True)
    json.dump({'built': time.strftime('%Y-%m-%dT%H%M'), 'cards': out}, open('index/specials.json', 'w'),
              ensure_ascii=False, separators=(',', ':'))
    print('done', len(out))


if __name__ == '__main__':
    main()
