import defaultRoles from './roles.json';

export const MAX_CHARACTERS = 100;

export const formatName = (id) =>
  id
    .replace(/_/g, ' ')
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/^./, (str) => str.toUpperCase())
    .trim();

const enrichCharacter = (id, rolesData) => {
  const role = rolesData.find((r) => r.id === id);
  if (role) {
    return { id, name: role.name, team: role.team };
  }
  return { id, name: formatName(id), team: 'Unknown' };
};

/**
 * Parse a script JSON (already JSON.parse'd) into { scriptName, characters }.
 * Throws on unrecognized format.
 */
export function parseScript(rawJson, rolesData = defaultRoles) {
  const parsedScript = { scriptName: 'Custom Script', characters: [] };

  if (Array.isArray(rawJson)) {
    rawJson.forEach((item) => {
      if (item.id === '_meta') {
        parsedScript.scriptName = item.name || 'Custom Script';
      } else if (typeof item === 'string') {
        parsedScript.characters.push(enrichCharacter(item, rolesData));
      } else if (item.id) {
        const enriched = enrichCharacter(item.id, rolesData);
        parsedScript.characters.push({
          id: item.id,
          name: item.name || enriched.name,
          team: item.team || enriched.team,
        });
      }
    });
  } else if (rawJson.characters) {
    parsedScript.characters = rawJson.characters.map((c) => {
      const enriched = enrichCharacter(c.id, rolesData);
      return { id: c.id, name: c.name || enriched.name, team: c.team || enriched.team };
    });
    parsedScript.scriptName = rawJson.scriptName || 'Custom Script';
  } else {
    throw new Error('Unrecognized format');
  }

  // The server rejects duplicate ids: keep the first occurrence of each.
  const seen = new Set();
  parsedScript.characters = parsedScript.characters.filter((ch) => {
    if (seen.has(ch.id)) return false;
    seen.add(ch.id);
    return true;
  });

  // Scripts usually have no Travellers; 16+ player games need them,
  // so append all known Travellers (capped at the server's 100-character limit).
  if (!parsedScript.characters.some((ch) => ch.team === 'traveller')) {
    const travellers = rolesData
      .filter((r) => r.team === 'traveller')
      .map((r) => ({ id: r.id, name: r.name, team: r.team }));
    const room = Math.max(0, MAX_CHARACTERS - parsedScript.characters.length);
    parsedScript.characters.push(...travellers.slice(0, room));
  }

  return parsedScript;
}
