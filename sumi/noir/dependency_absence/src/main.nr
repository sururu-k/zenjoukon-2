// Private 8-node adjacency matrix. Node 0 is the product; the verifier must
// independently fix the catalog, mask and expected graph commitment.
fn main(
    edges: [u8; 64],
    salt: [u8; 32],
    vulnerable: pub [u8; 8],
    commitment: pub [u8; 32],
) {
    let mut preimage: [u8; 96] = [0; 96];
    let mut reachable: [bool; 64] = [false; 64];
    for i in 0..64 {
        assert(edges[i] <= 1);
        preimage[i] = edges[i];
        reachable[i] = edges[i] == 1;
    }
    for i in 0..32 { preimage[64 + i] = salt[i]; }
    assert(std::hash::blake2s(preimage) == commitment);
    for i in 0..8 {
        assert(vulnerable[i] <= 1);
        reachable[8 * i + i] = true;
    }
    for k in 0..8 {
        for i in 0..8 {
            for j in 0..8 {
                reachable[8 * i + j] = reachable[8 * i + j] | (reachable[8 * i + k] & reachable[8 * k + j]);
            }
        }
    }
    for i in 0..8 { if vulnerable[i] == 1 { assert(!reachable[i]); } }
}
