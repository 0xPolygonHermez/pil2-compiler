const pil_parser = require("./pil_parser.js");

// Choice of the prime field, made before the compilation starts because the field is captured
// everywhere (processor, context, pilout, PRIME constant). It comes from --field and from the
// `#pragma field` lines of the main pil:
//
//     #pragma field goldilocks                    a known field, by its name or an alias
//     #pragma field 0xFFFFFFFF00000001            an anonymous prime
//     #pragma field m31 2**31 - 1                 a named prime
//
// The pragmas must be at the beginning of the main pil, before any statement (other pragmas
// may precede them). The value is a decimal or hexadecimal number, or an expression of numbers
// with + - * ** and parentheses.
//
// --field takes a name or a value. When the pil declares fields, --field must select one of
// them (by name or by value) and, without --field, the first one declared is used. When the pil
// declares none, --field is a known name or any prime, and Goldilocks is the default.

// Known fields, by name. A pil can't redefine any of them (nor their aliases) with another value.
const KNOWN_FIELDS = {
    mersenne31: (1n << 31n) - 1n,                   // 2-adicity 1: circle STARKs, no radix-2 NTT
    babybear: 15n * (1n << 27n) + 1n,               // 0x78000001
    koalabear: (1n << 31n) - (1n << 24n) + 1n,      // 0x7F000001
    goldilocks: (1n << 64n) - (1n << 32n) + 1n,     // 0xFFFFFFFF00000001
    // scalar field of BN254 (alt_bn128), the curve of Ethereum's precompiles
    bn128: 21888242871839275222246405745257275088548364400416034343698204186575808495617n,
    // scalar field of BLS12-381
    bls12_381: 0x73eda753299d7d483339d80809a1d80553bda402fffe5bfeffffffff00000001n,
    // scalar field of BLS12-377 (2-adicity 47)
    bls12_377: 0x12ab655e9a2ca55660b44d1e5c37b00159aa76fed00000010a11800000000001n,
    // scalar field of Grumpkin, the base field of BN254 (2-adicity 1)
    grumpkin: 21888242871839275222246405745257275088696311157297823662689037894645226208583n,
    // scalar field of secq256r1, the base field of P-256/secp256r1 (2-adicity 1)
    secq256r1: 0xffffffff00000001000000000000000000000000ffffffffffffffffffffffffn,
};
// other names of the known fields: alias => name
const FIELD_ALIASES = {
    bn254: 'bn128',
    bls12381: 'bls12_381',
    bls12377: 'bls12_377',
};
const DEFAULT_FIELD = 'goldilocks';

// name of a known field given its name or an alias (any case), false when it isn't known
function knownFieldName(name) {
    const lower = String(name).toLowerCase();
    if (Object.prototype.hasOwnProperty.call(KNOWN_FIELDS, lower)) return lower;
    return Object.prototype.hasOwnProperty.call(FIELD_ALIASES, lower) ? FIELD_ALIASES[lower] : false;
}

// key to compare field names: case insensitive, and the aliases of a known field share its key
function fieldKey(name) {
    return knownFieldName(name) || String(name).toLowerCase();
}

function knownFieldsList() {
    return Object.keys(KNOWN_FIELDS).map(name => {
        const aliases = Object.keys(FIELD_ALIASES).filter(alias => FIELD_ALIASES[alias] === name);
        return aliases.length ? `${name} (${aliases.join(', ')})` : name;
    }).join(', ');
}

const NAME_REGEX = /^[A-Za-z_][A-Za-z0-9_]*$/;

// value of a number or of an expression of numbers with + - * ** and parentheses
function parseFieldValue(text) {
    const tokens = String(text).match(/0[xX][0-9a-fA-F_]+|[0-9][0-9_]*|\*\*|[-+*()]|\S/g) ?? [];
    let pos = 0;
    const peek = () => tokens[pos];
    const fail = (msg) => { throw new Error(`invalid field value "${String(text).trim()}": ${msg}`); };
    const primary = () => {
        const token = tokens[pos++];
        if (typeof token === 'undefined') fail('unexpected end');
        if (token === '(') {
            const value = sum();
            if (tokens[pos++] !== ')') fail('missing )');
            return value;
        }
        if (token === '-') return -power();
        if (/^[0-9]/.test(token)) return BigInt(token.replace(/_/g, ''));
        fail(`unexpected "${token}"`);
    };
    const power = () => {
        const base = primary();
        if (peek() !== '**') return base;
        ++pos;
        const exp = power();
        if (exp < 0n) fail('negative exponent');
        return base ** exp;
    };
    const product = () => {
        let value = power();
        while (peek() === '*') { ++pos; value *= power(); }
        return value;
    };
    const sum = () => {
        let value = product();
        while (peek() === '+' || peek() === '-') {
            const op = tokens[pos++];
            value = op === '+' ? value + product() : value - product();
        }
        return value;
    };
    if (tokens.length === 0) fail('empty');
    const value = sum();
    if (pos < tokens.length) fail(`unexpected "${tokens[pos]}"`);
    return value;
}

function isValue(text) {
    return /^[\s(\-]*[0-9]/.test(text);
}

function modPow(base, exp, mod) {
    let result = 1n;
    base %= mod;
    while (exp > 0n) {
        if (exp & 1n) result = (result * base) % mod;
        base = (base * base) % mod;
        exp >>= 1n;
    }
    return result;
}

// Miller-Rabin with the first prime bases: deterministic below 3.3e24, a negligible error above
const MR_BASES = [2n, 3n, 5n, 7n, 11n, 13n, 17n, 19n, 23n, 29n, 31n, 37n, 41n, 43n, 47n, 53n, 59n, 61n, 67n, 71n];
function isPrime(n) {
    if (n < 2n) return false;
    for (const p of MR_BASES) {
        if (n === p) return true;
        if (n % p === 0n) return false;
    }
    let d = n - 1n;
    let s = 0;
    while ((d & 1n) === 0n) { d >>= 1n; ++s; }
    for (const a of MR_BASES) {
        let x = modPow(a, d, n);
        if (x === 1n || x === n - 1n) continue;
        let composite = true;
        for (let r = 1; r < s; ++r) {
            x = (x * x) % n;
            if (x === n - 1n) { composite = false; break; }
        }
        if (composite) return false;
    }
    return true;
}

// the known fields are primes, checked by the tests (test/field.js), not on each compilation
const KNOWN_PRIMES = new Set(Object.values(KNOWN_FIELDS));

function checkPrime(prime, where) {
    if (KNOWN_PRIMES.has(prime)) return prime;
    if (prime <= 2n || !isPrime(prime)) {
        throw new Error(`field ${prime} (${hex(prime)}) is not an odd prime ${where}`);
    }
    return prime;
}

function hex(value) {
    return '0x' + value.toString(16).toUpperCase();
}

// the text of a pragma without the comments that follow it on its line. The pragma token takes
// the whole line, comments included; a // comment ends the value, a /* */ one is skipped (an
// unclosed one ends the value too). The values of a field have no '/'.
function stripPragmaComments(text) {
    return text.replace(/\/\*.*?\*\//g, ' ').replace(/\/\/.*$|\/\*.*$/, '');
}

// `#pragma field` of the main pil: fields as [{name, prime, line}] in declaration order, without
// repetitions, and lines of all of them (repetitions included). Uses the lexer of the parser, so
// comments and strings are skipped as the compiler does.
function scanFieldPragmas(source, sourceName = 'main pil') {
    const lexer = pil_parser.parser.lexer;
    const PRAGMA = pil_parser.parser.symbols_['PRAGMA'];
    lexer.setInput(source, {});
    let fields = [];
    let lines = [];
    let statementFound = false;
    let token;
    while ((token = lexer.lex()) !== lexer.EOF) {
        if (token !== PRAGMA) {
            statementFound = true;
            continue;
        }
        const params = stripPragmaComments(lexer.yytext).trim().split(/\s+/);
        if (params[0] !== 'field') continue;
        const line = lexer.yylloc.first_line;
        const where = `at ${sourceName}:${line}`;
        if (statementFound) {
            throw new Error(`#pragma field must be at the beginning of the main pil, before any statement, ${where}`);
        }
        const args = params.slice(1);
        if (args.length === 0) {
            throw new Error(`#pragma field without name or value ${where}`);
        }
        let name = false;
        let prime;
        if (args.length === 1 && !isValue(args[0])) {
            name = args[0];
            const known = knownFieldName(name);
            if (known === false) {
                throw new Error(`unknown field ${name} ${where}, known fields are ${knownFieldsList()}, `
                              + `or declare it with its value as #pragma field ${name} <value>`);
            }
            prime = KNOWN_FIELDS[known];
        } else {
            if (!isValue(args[0])) {
                name = args[0];
                args.shift();
            }
            try {
                prime = parseFieldValue(args.join(' '));
            } catch (e) {
                throw new Error(`${e.message} ${where}`);
            }
        }
        if (name !== false) {
            if (!NAME_REGEX.test(name)) {
                throw new Error(`invalid field name ${name} ${where}`);
            }
            // a known field, or any of its aliases, can't be redefined with another value
            const known = knownFieldName(name);
            if (known !== false && KNOWN_FIELDS[known] !== prime) {
                const alias = known !== name.toLowerCase() ? ` (alias of ${known})` : '';
                throw new Error(`field ${name}${alias} is a known field with value ${hex(KNOWN_FIELDS[known])}, `
                              + `it could not be redefined as ${hex(prime)} ${where}`);
            }
            // the same name (or another alias of the same known field) could be declared again, for
            // compatibility, but only with the same value. The repeated declaration is ignored.
            const previous = fields.find(field => field.name !== false && fieldKey(field.name) === fieldKey(name));
            if (previous) {
                if (previous.prime !== prime) {
                    const as = previous.name.toLowerCase() !== name.toLowerCase() ? ` as ${previous.name}` : '';
                    throw new Error(`field ${name} ${where} was already declared${as} with value ${hex(previous.prime)} `
                                  + `at ${sourceName}:${previous.line}, it could not be redeclared as ${hex(prime)}`);
                }
                lines.push(line);
                continue;
            }
        }
        checkPrime(prime, where);
        fields.push({name, prime, line});
        lines.push(line);
    }
    return {fields, lines};
}

function fieldLabel(field) {
    return field.name === false ? hex(field.prime) : `${field.name} (${hex(field.prime)})`;
}

// Selects the field from the --field argument (undefined when not given) and the fields declared
// by the pragmas of the main pil. Returns {name, prime, pragmaLines}.
function resolveField(fieldArg, source = '', sourceName = 'main pil') {
    const {fields, lines: pragmaLines} = scanFieldPragmas(source, sourceName);
    const arg = typeof fieldArg === 'undefined' || fieldArg === false ? false : String(fieldArg).trim();

    if (arg === false) {
        if (fields.length > 0) return {...fields[0], pragmaLines};
        return {name: DEFAULT_FIELD, prime: KNOWN_FIELDS[DEFAULT_FIELD], pragmaLines};
    }

    let byValue = false;
    if (isValue(arg)) {
        byValue = checkPrime(parseFieldValue(arg), 'on --field');
    }
    const known = byValue === false ? knownFieldName(arg) : false;
    if (fields.length > 0) {
        let field;
        if (byValue !== false) {
            field = fields.find(field => field.prime === byValue);
        } else {
            // by name (aliases of a known field match among them) or, for a known field declared
            // with another name, by its value
            field = fields.find(field => field.name !== false && fieldKey(field.name) === fieldKey(arg));
            if (!field && known !== false) {
                field = fields.find(field => field.prime === KNOWN_FIELDS[known]);
            }
        }
        if (field) return {...field, pragmaLines};
        throw new Error(`--field ${arg} isn't one of the fields declared on ${sourceName}: ${fields.map(fieldLabel).join(', ')}`);
    }
    if (byValue !== false) {
        const name = Object.keys(KNOWN_FIELDS).find(name => KNOWN_FIELDS[name] === byValue) ?? false;
        return {name, prime: byValue, pragmaLines};
    }
    if (known === false) {
        throw new Error(`unknown field "${arg}": use ${knownFieldsList()}, a prime value (decimal or hexadecimal) `
                      + `or a field declared with #pragma field on the main pil`);
    }
    return {name: arg.toLowerCase(), prime: KNOWN_FIELDS[known], pragmaLines};
}

module.exports = { KNOWN_FIELDS, FIELD_ALIASES, DEFAULT_FIELD, knownFieldName, resolveField, scanFieldPragmas, parseFieldValue, isPrime, fieldLabel };
