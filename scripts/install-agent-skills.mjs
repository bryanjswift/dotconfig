// Restore the personal collection locally, then share it and the skills
// maintained in this checkout without taking over either global directory.
import {execFileSync} from 'node:child_process';
import {
  lstatSync,
  mkdirSync,
  readdirSync,
  readlinkSync,
  statSync,
  symlinkSync,
  unlinkSync,
} from 'node:fs';
import {homedir} from 'node:os';
import {join, resolve} from 'node:path';
import lock from '../config/agents/skills-lock.json' with {type: 'json'};

const agents = resolve(import.meta.dirname, '../config/agents');
const maintained = join(agents, 'skills');
const restored = join(agents, '.agents/skills');

// A restore can leave old directories behind. Only share upstream skills
// still in the lockfile, and check both sources before changing any links.
function sharedSkills() {
  const skills = new Map();
  for (const name of readdirSync(maintained)) {
    const dir = join(maintained, name);
    if (statSync(join(dir, 'SKILL.md'), {throwIfNoEntry: false})?.isFile()) {
      skills.set(name, dir);
    }
  }
  for (const name of Object.keys(lock.skills)) {
    if (!/^[a-z0-9][a-z0-9._-]*$/i.test(name)) {
      throw new Error(`Invalid skill directory name: ${name}`);
    }
    if (skills.has(name)) throw new Error(`Two shared skills named ${name}`);
    const dir = join(restored, name);
    if (!statSync(join(dir, 'SKILL.md'), {throwIfNoEntry: false})?.isFile()) {
      throw new Error(`Missing SKILL.md in ${dir}`);
    }
    skills.set(name, dir);
  }
  return skills;
}

// Only a same-name link into one of this checkout's two skill directories
// belongs to us. Leave other installers' files and links alone.
function planLinks(directory, skills) {
  const changes = [];
  const names = new Set([...skills.keys(), ...readdirSync(directory)]);
  for (const name of names) {
    const path = join(directory, name);
    const target = skills.get(name);
    const entry = lstatSync(path, {throwIfNoEntry: false});
    if (entry) {
      const current = entry.isSymbolicLink() ? readlinkSync(path) : null;
      if (current === target) continue;
      if (
        current !== join(maintained, name) &&
        current !== join(restored, name)
      ) {
        if (target) throw new Error(`Refusing to replace ${path}`);
        continue;
      }
      changes.push({action: 'unlink', path});
    }
    if (target) changes.push({action: 'link', path, target});
  }
  return changes;
}

execFileSync(
  'npx',
  ['-y', 'skills', 'install', '--frozen-lockfile', '-a', 'pi'],
  {
    cwd: agents,
    env: {...process.env, DO_NOT_TRACK: '1'},
    stdio: ['ignore', 'inherit', 'inherit'],
  },
);
const skills = sharedSkills();
const changes = ['.agents', '.claude'].flatMap((harness) => {
  const directory = join(homedir(), harness, 'skills');
  mkdirSync(directory, {recursive: true});
  return planLinks(directory, skills);
});
for (const change of changes) {
  if (change.action === 'unlink') unlinkSync(change.path);
  else symlinkSync(change.target, change.path);
  console.log(`${change.action}: ${change.path}`);
}
