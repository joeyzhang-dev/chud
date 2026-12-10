# Homebrew cask template for chud.
#
# This lives in the chud repo as a template; to make `brew install` work, copy
# it into a tap repository (e.g. a repo named "homebrew-tap" under the same
# GitHub owner, at Casks/chud.rb) and users run:
#
#   brew install --cask joeyzhang-dev/tap/chud
#
# Updating for a new release (after the GitHub Release for vX.Y.Z exists):
#   1. Set `version` to X.Y.Z (no leading "v").
#   2. Set `sha256` to the DMG's checksum. It's printed in the release notes, or:
#        curl -fsSL -o chud.dmg \
#          https://github.com/joeyzhang-dev/chud/releases/download/vX.Y.Z/chud-X.Y.Z-universal.dmg
#        shasum -a 256 chud.dmg
#   3. Check it: `brew audit --cask --new chud` and `brew install --cask ./chud.rb`.
#
# Unsigned (not notarized) builds still install, but macOS Gatekeeper blocks
# the first launch; see the release notes for the workaround.
cask "chud" do
  version "0.1.0"
  sha256 "REPLACE_WITH_SHA256_OF_THE_DMG"

  url "https://github.com/joeyzhang-dev/chud/releases/download/v#{version}/chud-#{version}-universal.dmg"
  name "chud"
  desc "Always-on-top notch island showing your AI coding-agent threads"
  homepage "https://github.com/joeyzhang-dev/chud"

  livecheck do
    url :url
    strategy :github_latest
  end

  # Electron 44+ requires macOS 13 (Ventura) or later.
  depends_on macos: ">= :ventura"

  app "chud.app"

  zap trash: [
    "~/Library/Application Support/chud",
    "~/Library/Caches/io.github.joeyzhang-dev.chud",
    "~/Library/Caches/io.github.joeyzhang-dev.chud.ShipIt",
    "~/Library/Logs/chud",
    "~/Library/Preferences/io.github.joeyzhang-dev.chud.plist",
    "~/Library/Saved Application State/io.github.joeyzhang-dev.chud.savedState",
  ]
end
