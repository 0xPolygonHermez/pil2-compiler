const { assert } = require('chai');
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const protobuf = require('protobufjs');
const { resolveField, parseFieldValue, isPrime, KNOWN_FIELDS } = require('../src/field.js');

// The prime field comes from --field (a known name, a prime value or a name declared by the pil) and
// from the `#pragma field` lines at the beginning of the main pil.

const GOLDILOCKS = KNOWN_FIELDS.goldilocks;
const BN128 = KNOWN_FIELDS.bn128;
const M31 = 2n ** 31n - 1n;
const BABYBEAR = 0x78000001n;
const KOALABEAR = 0x7f000001n;

const BODY = 'airtemplate A(int N = 2**4) { col witness a; col fixed L = [1,0...]; a * (1 - a) === 0; } airgroup G { A(); }\n';
const MULTI = '// supported fields\n#pragma message fields\n#pragma field m31 2**31 - 1\n#pragma field bb 0x78000001\n#pragma field goldilocks\n' + BODY;

const TMP = path.join(__dirname, '..', 'tmp', 'field');

function compile(name, source, args = [], extraFiles = {}) {
    fs.mkdirSync(TMP, { recursive: true });
    for (const [file, content] of Object.entries(extraFiles)) {
        fs.writeFileSync(path.join(TMP, file), content);
    }
    const pil = path.join(TMP, `${name}.pil`);
    const pilout = path.join(TMP, `${name}.pilout`);
    fs.writeFileSync(pil, source);
    const compiler = path.join(__dirname, '..', 'src', 'pil.js');
    try {
        // with a timeout, a compilation that never ends (as a sequence out of the field) fails
        const output = execFileSync(process.execPath, [compiler, pil, '-o', pilout, ...args], { encoding: 'utf8', stdio: 'pipe', timeout: 20000 });
        return { ok: true, output, pilout };
    } catch (error) {
        const timeout = error.signal === 'SIGTERM' ? 'TIMEOUT\n' : '';
        return { ok: false, output: timeout + (error.stdout || '') + (error.stderr || '') };
    }
}

function baseField(pilout) {
    const PilOut = protobuf.loadSync(path.join(__dirname, '..', 'src', 'pilout.proto')).lookupType('PilOut');
    const buf = PilOut.decode(fs.readFileSync(pilout)).baseField;
    let value = 0n;
    for (const byte of buf) value = (value << 8n) | BigInt(byte);
    return value;
}

describe('Field', function () {
    describe('values', function () {
        it('parses decimal, hexadecimal and expressions', function () {
            assert.equal(parseFieldValue('2147483647'), M31);
            assert.equal(parseFieldValue('0x7FFFFFFF'), M31);
            assert.equal(parseFieldValue('2**31 - 1'), M31);
            assert.equal(parseFieldValue('2**64 - 2**32 + 1'), GOLDILOCKS);
            assert.equal(parseFieldValue('15 * 2**27 + 1'), BABYBEAR);
            assert.equal(parseFieldValue('(2**7 - 1) * 2**24 + 1'), KOALABEAR);
        });
        it('refuses malformed values', function () {
            assert.throws(() => parseFieldValue('2**'), /invalid field value/);
            assert.throws(() => parseFieldValue('2 3'), /invalid field value/);
            assert.throws(() => parseFieldValue('(2'), /missing \)/);
        });
        it('checks primality', function () {
            for (const p of [3n, M31, BABYBEAR, KOALABEAR, GOLDILOCKS, BN128]) assert.isTrue(isPrime(p), String(p));
            for (const n of [1n, 9n, 561n, 2n ** 64n + 1n, BN128 + 2n]) assert.isFalse(isPrime(n), String(n));
        });
    });

    describe('selection', function () {
        it('is goldilocks without --field nor pragmas', function () {
            assert.equal(resolveField(undefined, BODY).prime, GOLDILOCKS);
        });
        it('takes a known name or a prime value on --field', function () {
            assert.equal(resolveField('bn128', BODY).prime, BN128);
            assert.equal(resolveField('BN128', BODY).prime, BN128);
            assert.equal(resolveField('0x7F000001', BODY).prime, KOALABEAR);
            assert.equal(resolveField('2130706433', BODY).prime, KOALABEAR);
            assert.equal(resolveField('0xFFFFFFFF00000001', BODY).name, 'goldilocks');
        });
        it('refuses unknown names and values that are not odd primes', function () {
            assert.throws(() => resolveField('foo', BODY), /unknown field "foo"/);
            assert.throws(() => resolveField('12', BODY), /not an odd prime/);
            assert.throws(() => resolveField('2', BODY), /not an odd prime/);
        });
        it('takes the first field declared when there is no --field', function () {
            const field = resolveField(undefined, MULTI, 'multi.pil');
            assert.equal(field.name, 'm31');
            assert.equal(field.prime, M31);
            assert.deepEqual(field.pragmaLines, [3, 4, 5]);
        });
        it('selects a declared field by name or by value', function () {
            assert.equal(resolveField('bb', MULTI).prime, BABYBEAR);
            assert.equal(resolveField('BB', MULTI).prime, BABYBEAR);
            assert.equal(resolveField('goldilocks', MULTI).prime, GOLDILOCKS);
            assert.equal(resolveField('2147483647', MULTI).name, 'm31');
        });
        it('refuses a --field that the pil does not declare', function () {
            assert.throws(() => resolveField('bn128', MULTI), /isn't one of the fields declared/);
            assert.throws(() => resolveField('0x7F000001', MULTI), /isn't one of the fields declared/);
        });
        it('accepts an anonymous prime on the pragma', function () {
            const field = resolveField(undefined, '#pragma field 0x7F000001\n' + BODY);
            assert.equal(field.prime, KOALABEAR);
            assert.isFalse(field.name);
        });
        it('ignores pragmas inside comments and strings', function () {
            const source = '/* #pragma field 7 */\n// #pragma field 11\n' + BODY + 'string s = "#pragma field 13";\n';
            assert.equal(resolveField(undefined, source).prime, GOLDILOCKS);
        });
        it('accepts comments after a pragma, on its line', function () {
            const source = '#pragma field m31 2**31 - 1   // named prime\n'
                         + '#pragma field /* bb */ babybear/* x */\n'
                         + '#pragma field 0x7F000001 /* open\n' + BODY;
            const field = resolveField(undefined, source);
            assert.equal(field.name, 'm31');
            assert.equal(field.prime, M31);
            assert.equal(resolveField('babybear', source).prime, BABYBEAR);
            assert.equal(resolveField('0x7F000001', source).prime, KOALABEAR);
            assert.throws(() => resolveField(undefined, '#pragma field // nothing\n' + BODY), /without name or value/);
            // the example of doc/quick_reference.md compiles
            const result = compile('pragma_comments', '#pragma field m31 2**31 - 1                // named prime\n'
                                 + '#pragma field goldilocks                   // known field, by its name or an alias\n' + BODY);
            assert.isTrue(result.ok, result.output);
            assert.match(result.output, /field .*m31 \(0x7FFFFFFF\)/);
        });
    });

    describe('known fields and aliases', function () {
        it('knows the typical fields by name', function () {
            assert.equal(resolveField('mersenne31', BODY).prime, M31);
            assert.equal(resolveField('babybear', BODY).prime, BABYBEAR);
            assert.equal(resolveField('koalabear', BODY).prime, KOALABEAR);
            assert.equal(resolveField('bls12_381', BODY).prime, 0x73eda753299d7d483339d80809a1d80553bda402fffe5bfeffffffff00000001n);
            assert.equal(resolveField('bls12_377', BODY).prime, 8444461749428370424248824938781546531375899335154063827935233455917409239041n);
            assert.equal(resolveField('grumpkin', BODY).prime, 21888242871839275222246405745257275088696311157297823662689037894645226208583n);
            assert.equal(resolveField('secq256r1', BODY).prime, 115792089210356248762697446949407573530086143415290314195533631308867097853951n);
            // the compiler doesn't check the primality of the known fields, this is the check
            for (const [name, prime] of Object.entries(KNOWN_FIELDS)) assert.isTrue(isPrime(prime), name);
        });
        it('takes bn254 as an alias of bn128', function () {
            assert.equal(resolveField('bn254', BODY).prime, BN128);
            assert.equal(resolveField(undefined, '#pragma field bn254\n' + BODY).prime, BN128);
        });
        it('takes bls12381 and bls12377 as aliases of bls12_381 and bls12_377', function () {
            assert.equal(resolveField('bls12381', BODY).prime, KNOWN_FIELDS.bls12_381);
            assert.equal(resolveField('bls12377', BODY).prime, KNOWN_FIELDS.bls12_377);
            assert.equal(resolveField('bls12381', '#pragma field bls12_381\n#pragma field goldilocks\n' + BODY).prime, KNOWN_FIELDS.bls12_381);
            assert.equal(resolveField(undefined, '#pragma field bls12377\n#pragma field bls12_377\n' + BODY).prime, KNOWN_FIELDS.bls12_377);
            assert.throws(() => resolveField(undefined, '#pragma field bls12381 0x78000001\n' + BODY), /bls12381 \(alias of bls12_381\)/);
        });
        it('selects a declared field by any of its aliases', function () {
            assert.equal(resolveField('bn254', '#pragma field bn128\n#pragma field goldilocks\n' + BODY).prime, BN128);
            assert.equal(resolveField('BN128', '#pragma field goldilocks\n#pragma field bn254\n' + BODY).prime, BN128);
        });
        it('selects a known field declared with another name by its value', function () {
            const field = resolveField('babybear', '#pragma field m31 2**31 - 1\n#pragma field bb 0x78000001\n' + BODY);
            assert.equal(field.name, 'bb');
            assert.equal(field.prime, BABYBEAR);
        });
        it('accepts the same known field declared again, by name or by another alias', function () {
            const field = resolveField(undefined, '#pragma field bn128\n#pragma field bn254\n#pragma field BN128 ' + BN128 + '\n' + BODY);
            assert.equal(field.name, 'bn128');
            assert.equal(field.prime, BN128);
            assert.deepEqual(field.pragmaLines, [1, 2, 3]);
        });
        it('refuses to redefine an alias with another value', function () {
            assert.throws(() => resolveField(undefined, '#pragma field bn254 0x78000001\n' + BODY),
                          /field bn254 \(alias of bn128\) is a known field .* could not be redefined/);
            assert.throws(() => resolveField(undefined, '#pragma field babybear 2**31 - 1\n' + BODY), /could not be redefined/);
            assert.equal(resolveField(undefined, '#pragma field bn254 ' + BN128 + '\n' + BODY).prime, BN128);
        });
    });

    describe('pragma errors', function () {
        it('must be before any statement', function () {
            assert.throws(() => resolveField(undefined, 'int x = 1;\n#pragma field bb 0x78000001\n' + BODY, 'late.pil'),
                          /beginning of the main pil.*late\.pil:2/);
        });
        it('refuses values that are not primes', function () {
            assert.throws(() => resolveField(undefined, '#pragma field bad 15\n' + BODY), /not an odd prime/);
        });
        it('accepts a name declared again with the same value', function () {
            const source = '#pragma field m31 2**31-1\n#pragma field bb 0x78000001\n#pragma field M31 0x7FFFFFFF\n' + BODY;
            assert.deepEqual(resolveField(undefined, source).pragmaLines, [1, 2, 3]);
            assert.equal(resolveField('m31', source).prime, M31);
            assert.throws(() => resolveField('bn128', source), /declared on .*: m31 \(0x7FFFFFFF\), bb \(0x78000001\)$/);
        });
        it('refuses a name declared again with another value', function () {
            assert.throws(() => resolveField(undefined, '#pragma field m31 2**31-1\n#pragma field M31 7\n' + BODY),
                          /field M31 at .*:2 was already declared with value 0x7FFFFFFF .* could not be redeclared as 0x7/);
        });
        it('refuses to redefine a known field with another value', function () {
            assert.throws(() => resolveField(undefined, '#pragma field goldilocks 7\n' + BODY), /could not be redefined/);
            assert.equal(resolveField(undefined, '#pragma field goldilocks 2**64 - 2**32 + 1\n' + BODY).prime, GOLDILOCKS);
        });
        it('refuses unknown names without value', function () {
            assert.throws(() => resolveField(undefined, '#pragma field m31\n' + BODY), /unknown field m31/);
        });
        it('refuses a pragma without arguments', function () {
            assert.throws(() => resolveField(undefined, '#pragma field\n' + BODY), /without name or value/);
        });
    });

    describe('compilation', function () {
        this.timeout(30000);
        it('writes the field of the pragma on the pilout', function () {
            const result = compile('multi', MULTI);
            assert.isTrue(result.ok, result.output);
            assert.equal(baseField(result.pilout), M31);
        });
        it('writes the field selected with --field on the pilout', function () {
            const result = compile('multi_bb', MULTI, ['--field', 'bb']);
            assert.isTrue(result.ok, result.output);
            assert.equal(baseField(result.pilout), BABYBEAR);
        });
        it('writes a prime given as value on --field', function () {
            const result = compile('koalabear', BODY, ['--field', '0x7F000001']);
            assert.isTrue(result.ok, result.output);
            assert.equal(baseField(result.pilout), KOALABEAR);
        });
        it('compiles on a known field of more than 64 bits', function () {
            const result = compile('grumpkin', BODY, ['--field', 'grumpkin']);
            assert.isTrue(result.ok, result.output);
            assert.equal(baseField(result.pilout), 21888242871839275222246405745257275088696311157297823662689037894645226208583n);
        });
        it('takes --prime and -p as aliases of --field', function () {
            for (const option of ['--prime', '-p']) {
                const result = compile('prime_alias', BODY, [option, 'babybear']);
                assert.isTrue(result.ok, result.output);
                assert.equal(baseField(result.pilout), BABYBEAR, option);
            }
        });
        it('refuses more than one field', function () {
            const result = compile('two_fields', BODY, ['--field', 'babybear', '-p', 'koalabear']);
            assert.isFalse(result.ok);
            assert.match(result.output, /only one field could be specified .* 2 were given: babybear, koalabear/);
        });
        it('compiles a pil that repeats a field declaration', function () {
            const result = compile('repeated', '#pragma field goldilocks\n#pragma field bb 0x78000001\n#pragma field GOLDILOCKS\n' + BODY, ['--field', 'bb']);
            assert.isTrue(result.ok, result.output);
            assert.equal(baseField(result.pilout), BABYBEAR);
        });
        it('refuses a field pragma on an included file', function () {
            const result = compile('include', 'require "field_child.pil";\n' + BODY, [], { 'field_child.pil': '#pragma field m31 2**31-1\n' });
            assert.isFalse(result.ok);
            assert.match(result.output, /#pragma field only could be used at the beginning of the main pil/);
        });
        it('reports an invalid --field', function () {
            const result = compile('invalid', MULTI, ['--field', 'bn128']);
            assert.isFalse(result.ok);
            assert.match(result.output, /--field bn128 isn't one of the fields declared on invalid\.pil/);
        });
    });

    // on a small field a value of a sequence could be greater than the prime: it was silently
    // reduced and, on geometric sequences, the search of the last value never ended.
    describe('sequences out of the field', function () {
        this.timeout(60000);
        const seqPil = (n, seq) => `airtemplate A(int N = 2**${n}) { col witness a; col fixed F = ${seq}; a * F === 0; } airgroup G { A(); }\n`;
        const OUT = /Sequence value .* is out of the field, it must be between -1006632960 and 2013265920 \(prime 2013265921, 0x78000001\)/;
        const refuse = (name, n, seq, field = 'babybear') => {
            const result = compile(name, seqPil(n, seq), ['--field', field]);
            assert.isFalse(result.ok, seq);
            assert.notMatch(result.output, /^TIMEOUT/, seq);
            return result.output;
        };
        const accept = (name, n, seq, field = 'babybear') => {
            const result = compile(name, seqPil(n, seq), ['--field', field]);
            assert.isTrue(result.ok, seq + '\n' + result.output);
        };
        it('refuses a geometric sequence whose last value is greater than the prime (it never ended)', function () {
            assert.match(refuse('seq_geom_end', 6, '[1,2..*..2**31]...'), OUT);
            assert.match(refuse('seq_geom_end_gl', 6, '[1,2..*..2**64]...', 'goldilocks'), /Sequence value 18446744073709551616 is out of the field/);
        });
        it('refuses values, limits and repeated values greater than the prime', function () {
            assert.match(refuse('seq_list', 4, '[1,2013265921,3]...'), OUT);
            assert.match(refuse('seq_range', 4, '[2013265919..2013265921]...'), OUT);
            assert.match(refuse('seq_arith', 4, '[0,2**29..+..2**32]...'), OUT);
            assert.match(refuse('seq_repeat', 4, '[2**31:4,0...]'), OUT);
            // more negative than -(prime-1)/2
            assert.match(refuse('seq_neg', 4, '[-1,-1006632961,0]...'), OUT);
            assert.match(refuse('seq_neg_range', 4, '[-1006632961..-1006632958]...'), OUT);
            assert.match(refuse('seq_neg_p', 4, '[-2013265920,0]...'), OUT);
        });
        it('ends a geometric sequence whose ratio does not reach the last value', function () {
            assert.match(refuse('seq_geom_ratio', 6, '[1,3..*..2**30]...'), /geometric seq calculation/);
        });
        it('accepts values inside the field', function () {
            accept('seq_ok_geom', 6, '[1,2..*..2**30]...');
            accept('seq_ok_pad', 5, '[1,2..*..2**30]...');
            accept('seq_ok_range', 4, '[2013265919..2013265920]...');
            accept('seq_ok_neg', 4, '[-1,-1006632960,0]...');
            accept('seq_ok_max', 4, '[2013265920,0]...');
            accept('seq_ok_gl', 6, '[1,2..*..]', 'goldilocks');
        });
        it('generates the padding values with field operations, without checking them', function () {
            // powers of 2 in the field: from 2**31 they are reduced, as [1, PRIME - 2..*..] on big_fixed.pil
            accept('seq_pad_geom', 6, '[1,2..*..]');
            const src = 'airtemplate A(int N = 2**6) { col witness a; col fixed F = [1,2..*..]; a * F === 0;'
                      + ' assert_eq(F[31], 2**31 - PRIME); assert_eq(F[63], 2**63 % PRIME); } airgroup G { A(); }\n';
            const result = compile('seq_pad_values', src, ['--field', 'babybear']);
            assert.isTrue(result.ok, result.output);
        });
    });
});
