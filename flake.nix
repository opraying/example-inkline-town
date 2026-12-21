{
  description = "example-inkline-town — MoonBit UI/graphics showcase example";

  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/ef34387ddd751e1ab8857adf4676492d32eb24ec";
    # moon 0.1.20261119 / moonc v0.10.22+124d61d05. Named below; do not use
    # packages.latest, which is v0.10.20 on the previous overlay pin.
    moonbit-overlay.url = "github:moonbit-community/moonbit-overlay/4f969ddebb79b1968167e29518a5a8bd0df57033";
  };

  outputs =
    { nixpkgs, moonbit-overlay, ... }:
    let
      systems = [
        "aarch64-darwin"
        "x86_64-darwin"
        "aarch64-linux"
        "x86_64-linux"
      ];
      forEachSystem = nixpkgs.lib.genAttrs systems;
    in
    {
      devShells = forEachSystem (
        system:
        let
          pkgs = import nixpkgs {
            inherit system;
            config.allowUnfree = true;
          };
          # Compiler every mbt-* package is built and checked with.
          # Missing on systems the overlay does not publish.
          moonbitVersion = "v1.0.0-rc2+ca74ebe6d+454d7df";
          moonbitToolchain = moonbit-overlay.packages.${system}.${moonbitVersion} or null;
        in
        {
          default = pkgs.mkShellNoCC {
            packages = [
              pkgs.git
              pkgs.curl
              pkgs.python3
              pkgs.nodejs
            ]
            ++ pkgs.lib.optionals (moonbitToolchain != null) [
              moonbitToolchain
            ];
            shellHook = ''
              echo "example-inkline-town: moon=$(command -v moon || echo missing)"
            '';
          };
        }
      );
    };
}
