// Exactly three private edges, each in the same four-leaf Merkle tree.
// Public endpoints, root and fixed path length are not hidden.
fn main(
    vertices: [[u8; 32]; 4],
    leaf_salts: [[u8; 16]; 3],
    siblings: [[[u8; 32]; 2]; 3],
    directions: [[u8; 2]; 3],
    start: pub [u8; 32],
    end: pub [u8; 32],
    root: pub [u8; 32],
) {
    assert(vertices[0] == start);
    assert(vertices[3] == end);
    for edge in 0..3 {
        let mut leaf: [u8; 81] = [0; 81];
        leaf[0] = 0;
        for i in 0..32 {
            leaf[1 + i] = vertices[edge][i];
            leaf[33 + i] = vertices[edge + 1][i];
        }
        for i in 0..16 { leaf[65 + i] = leaf_salts[edge][i]; }
        let mut current = std::hash::blake2s(leaf);
        for level in 0..2 {
            assert(directions[edge][level] <= 1);
            let mut parent: [u8; 65] = [0; 65];
            parent[0] = 1;
            for i in 0..32 {
                if directions[edge][level] == 0 {
                    parent[1 + i] = current[i];
                    parent[33 + i] = siblings[edge][level][i];
                } else {
                    parent[1 + i] = siblings[edge][level][i];
                    parent[33 + i] = current[i];
                }
            }
            current = std::hash::blake2s(parent);
        }
        assert(current == root);
    }
}
