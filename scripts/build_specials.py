"""Builds index/specials.json: stamped and special printings that the TCGdex catalog doesn't list.

TCGplayer files these under their own sets, e.g.
  League & Championship Cards  "Blaziken - 14/111 (National Championships) [Staff]"
  World Championship Decks     "Rayquaza ex (Delta Species) - 2007 (Tom Roos)"   (number 97/101)
  Miscellaneous Cards & Products "Snorlax - 80/106 (Build-a-Bear Workshop Exclusive)"
  Prize Pack Series, Deck Exclusives, Professor Program, Trick or Trade, Alternate Art Promos…
The data comes from tcgcsv.com (a free daily copy of TCGplayer's catalog and prices), which the
site can't read from a phone directly (no CORS), so a GitHub job saves the slice the site needs.

Output: {"built": "...", "cards": [[productId, baseName, label, number], ...]}
No prices: the site reads live TCGplayer and eBay comps, and leaving them out keeps the file small on show data.
"""
import json, re, time, os, requests

BASE = 'https://tcgcsv.com/tcgplayer/3/'
KEEP = re.compile(r'league|championship|miscellaneous|deck exclusive|prize pack|alternate art|professor|trick or trade|'
                  r'countdown|player placement|best of', re.I)
SHORT = [(r'world championship', 'World Championship Deck'), (r'league', 'League & Championship'),
         (r'miscellaneous', 'Misc. promo'), (r'deck exclusive', 'Deck exclusive'), (r'prize pack', 'Prize Pack'),
         (r'alternate art', 'Alternate art promo'), (r'professor', 'Professor Program'), (r'trick or trade', 'Trick or Trade'),
         (r'countdown', 'Countdown Calendar'), (r'player placement', 'Player placement promo'), (r'best of', 'Best of promo')]
S = requests.Session(); S.headers['User-Agent'] = 'chaundoo-card-scan-specials (github.com/Chaundoo/card-scan)'


def get(path):
    for i in range(5):
        try:
            r = S.get(BASE + path, timeout=40); r.raise_for_status(); return r.json()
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


def main():
    groups = get('groups')
    if not groups: raise SystemExit('tcgcsv groups unavailable')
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
