#!/usr/bin/env python3
"""Helpers for the series desk. Each subcommand does one mechanical step between two workflows.

  split-audit    workflow output -> one work order per post in <work>/orders/
  openings       print each post's title, description and text before the first heading
  snapshot       copy the base version of each post to <work>/before/
  prepare-eval   build blind A/B copies of two versions of each post in <work>/<out>/
  score-eval     decode an evaluation result with its key and print the scores
  polish-orders  turn an evaluation result into one polish order per post in <work>/polish/

A workflow output file is the JSON the Workflow tool writes for a finished run. Its `result` key
holds what the script returned. A file that already is that result works too.
"""
import argparse, hashlib, json, os, re, subprocess, sys


def load_result(path):
    data = json.load(open(path))
    if isinstance(data, dict) and 'result' in data:
        data = data['result']
    if isinstance(data, str):
        data = json.loads(data)
    return data


def git_show(repo, ref, path):
    return subprocess.check_output(['git', '-C', repo, 'show', f'{ref}:{path}'])


def read_version(repo, ref, path):
    """ref 'WORKTREE' reads the file on disk; anything else is a git ref."""
    if ref == 'WORKTREE':
        return open(os.path.join(repo, path), 'rb').read()
    return git_show(repo, ref, path)


def numbered(slugs):
    """A post is given as `slug`, or as `n:slug` when its order number is not its position."""
    out = []
    for i, item in enumerate(slugs):
        n, _, slug = item.rpartition(':')
        out.append((int(n) if n else i, slug))
    return out


def write(path, text):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, 'w') as f:
        f.write(text)


def cmd_split_audit(a):
    d = load_result(a.output)
    out = os.path.join(a.work, 'orders')
    os.makedirs(out, exist_ok=True)
    json.dump(d, open(os.path.join(out, '_all.json'), 'w'), indent=1)
    openings = {o['slug']: o for o in (d.get('openings') or {}).get('posts', [])}
    totals = {'high': 0, 'medium': 0, 'low': 0}
    for audit in d['audits']:
        if not audit:
            continue
        opening = openings.get(audit['slug'])
        if opening:
            audit = {**audit, 'opening': opening}
        json.dump(audit, open(os.path.join(out, audit['slug'] + '.json'), 'w'), indent=1)
        sev = [e.get('severity', 'low') for e in audit.get('errors', [])]
        for s in sev:
            totals[s] = totals.get(s, 0) + 1
        print(f"{audit['slug']}: {len(sev)} errors ({sev.count('high')} high), "
              f"{len(audit.get('depth', []))} depth, {len(audit.get('writing', []))} writing, "
              f"opening {opening['pull'] if opening else 'not read'}")
    if d.get('continuity'):
        json.dump(d['continuity'], open(os.path.join(out, '_continuity.json'), 'w'), indent=1)
        c = d['continuity']
        print('continuity:', ', '.join(f"{len(v)} {k}" for k, v in c.items() if isinstance(v, list)))
    print('errors by severity:', totals)
    print('work orders in', out)


def cmd_openings(a):
    """Print the title, description and opening (all text before the first heading) of each post."""
    for n, slug in numbered(a.slugs):
        with open(os.path.join(a.repo, a.posts_dir, slug + '.md')) as f:
            _, front, body = f.read().split('---\n', 2)
        keep = [l for l in front.splitlines() if l.startswith(('title:', 'description:'))]
        print(f'===== {n}. {slug}', *keep, '', re.split(r'^## ', body, maxsplit=1, flags=re.M)[0].strip(), '', sep='\n')


def cmd_snapshot(a):
    out = os.path.join(a.work, 'before')
    os.makedirs(out, exist_ok=True)
    posts = numbered(a.slugs)
    for _, slug in posts:
        data = read_version(a.repo, a.ref, f'{a.posts_dir}/{slug}.md')
        open(os.path.join(out, slug + '.md'), 'wb').write(data)
    print(f'{len(posts)} posts at {a.ref} copied to {out}')


def normalise(text, pairs):
    text = re.sub(r'^updatedDate:.*\n', '', text, flags=re.M)
    for old, new in pairs:
        text = text.replace(old, new)
    return text


def cmd_prepare_eval(a):
    """The key goes to <work>/eval-key/<out>.json, outside the directory the judges read."""
    out = os.path.join(a.work, a.out)
    if os.path.exists(out):
        sys.exit(f'{out} exists: remove it or pick another --out')
    pairs = [p.split('=', 1) for p in a.replace]
    # Balanced assignment: order the posts by a hash of the seed, then alternate.
    posts = numbered(a.slugs)
    order = sorted((slug for _, slug in posts), key=lambda s: hashlib.sha256((a.seed + s).encode()).hexdigest())
    key = {}
    for i, slug in posts:
        first_is_before = order.index(slug) % 2 == 0
        key[slug] = {'A': 'before', 'B': 'after'} if first_is_before else {'A': 'after', 'B': 'before'}
        d = os.path.join(out, f'{i}-{slug}')
        for label, which in key[slug].items():
            ref = a.before if which == 'before' else a.after
            text = normalise(read_version(a.repo, ref, f'{a.posts_dir}/{slug}.md').decode(), pairs)
            if not a.text_only:
                os.makedirs(os.path.join(d, f'{label}-images'), exist_ok=True)
                for name in sorted(set(re.findall(r'\./images/([\w.-]+)', text))):
                    data = read_version(a.repo, ref, f'{a.posts_dir}/images/{name}')
                    open(os.path.join(d, f'{label}-images', name), 'wb').write(data)
                text = text.replace('./images/', f'./{label}-images/')
            write(os.path.join(d, f'{label}.md'), text)
    if len(posts) > 1 and not a.text_only:
        x_is_before = int(hashlib.sha256((a.seed + '_series').encode()).hexdigest(), 16) % 2 == 0
        key['_series'] = {'X': 'before', 'Y': 'after'} if x_is_before else {'X': 'after', 'Y': 'before'}
        for label, which in key['_series'].items():
            ref = a.before if which == 'before' else a.after
            for i, slug in posts:
                text = normalise(read_version(a.repo, ref, f'{a.posts_dir}/{slug}.md').decode(), pairs)
                write(os.path.join(out, f'series-{label}', f'{i}-{slug}.md'), text)
    keyfile = os.path.join(a.work, 'eval-key', a.out + '.json')
    write(keyfile, json.dumps(key, indent=1))
    print(f'blind copies in {out}')
    print(f'key in {keyfile} (do not show it to the judges)')
    if not a.text_only:
        print('next: render the diagrams, e.g.')
        print(f"  node {os.path.dirname(os.path.abspath(__file__))}/render-svg.cjs --beside $(find {out} -name '*.svg')")


def decode(result, key):
    """Yield (slug, before_scores, after_scores, better, post) for each judged post."""
    for p in result['posts']:
        if p.get('failed'):
            yield p['slug'], None, None, 'failed', p
            continue
        k = key[p['slug']]
        inv = {v: lab for lab, v in k.items()}
        better = 'tie' if p['better'] == 'tie' else k[p['better']]
        yield p['slug'], p['scores_' + inv['before']], p['scores_' + inv['after']], better, p


def cmd_score_eval(a):
    result, key = load_result(a.output), json.load(open(a.key))
    dims, sums, n = None, {}, 0
    claims = {'before': {}, 'after': {}}
    for slug, before, after, better, p in decode(result, key):
        if before is None:
            print(f'{slug}: judge failed')
            continue
        dims = dims or list(before.keys())
        n += 1
        print(f"{slug}: better={better} ({p['margin']})  " +
              '  '.join(f'{x} {before[x]}>{after[x]}' for x in dims))
        for x in dims:
            s = sums.setdefault(x, [0, 0])
            s[0] += before[x]
            s[1] += after[x]
        for c in p.get('claims', []):
            which = key[slug][c['version']]
            claims[which][c['verdict']] = claims[which].get(c['verdict'], 0) + 1
    if n:
        print('MEAN before>after:  ' + '  '.join(f'{x} {s[0]/n:.1f}>{s[1]/n:.1f}' for x, s in sums.items()))
    if any(claims.values()):
        print('claims, before:', claims['before'])
        print('claims, after: ', claims['after'])
    s = result.get('series')
    if s and not s.get('failed') and '_series' in key:
        k = key['_series']
        inv = {v: lab for lab, v in k.items()}
        b, af = s['scores_' + inv['before']], s['scores_' + inv['after']]
        better = 'tie' if s['better'] == 'tie' else k[s['better']]
        print(f"SERIES: better={better} ({s['margin']})  " + '  '.join(f'{x} {b[x]}>{af[x]}' for x in b))
        print('contradictions before/after:', len(s['contradictions_' + inv['before']]),
              len(s['contradictions_' + inv['after']]))


def bullets(items):
    return ''.join(f'- {x}\n' for x in items) or '- none\n'


def cmd_polish_orders(a):
    """Writes the judge's findings per post. The desk then adds its decisions at the top of each file."""
    result, key = load_result(a.output), json.load(open(a.key))
    for slug, before, after, better, p in decode(result, key):
        if before is None:
            continue
        k = key[slug]
        inv = {v: lab for lab, v in k.items()}
        A, B = inv['after'], inv['before']
        words = len(open(os.path.join(a.repo, a.posts_dir, slug + '.md')).read().split())
        text = (f'# Polish order: {slug}\n\n'
                f'Current length: {words} words by `wc -w`. Limit after this pass: at most {words} words.\n\n'
                '## Desk decisions (these win over the judge where they differ)\n\n'
                '- TODO: the desk writes these before the polish workflow starts.\n\n'
                '## Judge: fixes still needed, most important first\n' + bullets(p['fixes_for_better_version']) +
                '\n## Judge: claims in the revised post that did not fully hold\n' +
                bullets(f"[{c['verdict']}] {c['claim']}\n  Evidence: {c['evidence']}"
                        for c in p['claims'] if c['version'] == A and c['verdict'] != 'holds') +
                '\n## Judge: passages weaker than in the published version\n' + bullets(p['weaker_in_' + A]) +
                '\n## Judge: valuable and only in the published version '
                '(restore ONLY what the desk decisions name)\n' + bullets(p['valuable_only_in_' + B]) +
                '\n## Judge on length\n' + p['length_' + A] + '\n')
        write(os.path.join(a.work, 'polish', slug + '.md'), text)
        print(f'{slug}: {words} words, better={better}')
    s = result.get('series')
    if s and not s.get('failed') and '_series' in key:
        inv = {v: lab for lab, v in key['_series'].items()}
        A = inv['after']
        write(os.path.join(a.work, 'polish', '_series.md'),
              '# Series judge, on the revised set\n\n## Fixes, most important first\n' +
              bullets(s['fixes_for_better_set']) + '\n## Contradictions\n' + bullets(s['contradictions_' + A]) +
              '\n## Repeats\n' + bullets(s['duplication_' + A]) +
              '\n## Better in the published set\n' + bullets(s['better_in_' + inv['before']]))
    print('orders in', os.path.join(a.work, 'polish'), '(fill in the desk decisions before running the polish workflow)')


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest='cmd', required=True)

    s = sub.add_parser('split-audit')
    s.add_argument('--output', required=True, help='audit workflow output file')
    s.add_argument('--work', required=True)
    s.set_defaults(fn=cmd_split_audit)

    s = sub.add_parser('openings')
    s.add_argument('--repo', required=True)
    s.add_argument('--posts-dir', default='src/content/blog')
    s.add_argument('slugs', nargs='+', metavar='slug', help='slug, or n:slug to set the order number')
    s.set_defaults(fn=cmd_openings)

    s = sub.add_parser('snapshot')
    s.add_argument('--repo', required=True)
    s.add_argument('--work', required=True)
    s.add_argument('--ref', default='HEAD')
    s.add_argument('--posts-dir', default='src/content/blog')
    s.add_argument('slugs', nargs='+', metavar='slug', help='slug, or n:slug to set the order number')
    s.set_defaults(fn=cmd_snapshot)

    s = sub.add_parser('prepare-eval')
    s.add_argument('--repo', required=True)
    s.add_argument('--work', required=True)
    s.add_argument('--before', required=True, help='git ref of the version to compare against')
    s.add_argument('--after', default='WORKTREE', help='git ref, or WORKTREE for the files on disk')
    s.add_argument('--out', default='eval', help='directory name under <work>')
    s.add_argument('--seed', default='desk', help='change it to get a different A/B assignment')
    s.add_argument('--text-only', action='store_true', help='no images and no series sets (for the re-check)')
    s.add_argument('--replace', action='append', default=[], metavar='OLD=NEW',
                   help='text to normalise in both versions so it gives nothing away, e.g. a date')
    s.add_argument('--posts-dir', default='src/content/blog')
    s.add_argument('slugs', nargs='+', metavar='slug', help='slug, or n:slug to set the order number')
    s.set_defaults(fn=cmd_prepare_eval)

    for name, fn in (('score-eval', cmd_score_eval), ('polish-orders', cmd_polish_orders)):
        s = sub.add_parser(name)
        s.add_argument('--output', required=True, help='evaluation workflow output file')
        s.add_argument('--key', required=True, help='<work>/eval-key/<out>.json from prepare-eval')
        if name == 'polish-orders':
            s.add_argument('--repo', required=True)
            s.add_argument('--work', required=True)
            s.add_argument('--posts-dir', default='src/content/blog')
        s.set_defaults(fn=fn)

    a = ap.parse_args()
    a.fn(a)


if __name__ == '__main__':
    main()
