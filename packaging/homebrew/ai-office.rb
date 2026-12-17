# Homebrew formula for AI Office. Template: the release workflow (.github/workflows/release.yml) fills in
# @VERSION@ and @SHA256@ on every v* tag and pushes the result to ozgunakin/homebrew-ai-office.
class AiOffice < Formula
  desc "One control surface for your AI work: Claude, ChatGPT, Gemini and Kimi sessions in one place"
  homepage "https://github.com/ozgunakin/ai-office"
  url "https://github.com/ozgunakin/ai-office/releases/download/v@VERSION@/ai-office-@VERSION@.tar.gz"
  sha256 "@SHA256@"
  license "Apache-2.0"

  depends_on :macos
  depends_on "node@22"

  # Leave the prebuilt binaries inside the packages (claude, codex…) untouched
  skip_clean "libexec"

  def install
    node = Formula["node@22"]
    ENV.prepend_path "PATH", node.opt_bin
    # Dependencies are installed here, for this Mac's CPU (providers' binaries included)
    # (the cache is in a hidden folder: Dir["*"] does not copy it into the install)
    system "npm", "ci", "--omit=dev", "--no-audit", "--no-fund", "--cache", buildpath/".npm-cache"
    libexec.install Dir["*"]
    (bin/"ai-office").write_env_script libexec/"bin/ai-office",
      AI_OFFICE_NODE: node.opt_bin/"node",
      AI_OFFICE_APP:  opt_libexec,
      AI_OFFICE_BREW: "1"
  end

  def caveats
    <<~EOS
      Start AI Office (it also starts with your Mac from then on):
        ai-office start
      Then open http://localhost:4320 (on this Mac no key is needed):
        ai-office open
      Check what is missing:
        ai-office doctor
      Update later with:
        ai-office update
      Setup guide, also for AI assistants:
        https://github.com/ozgunakin/homebrew-ai-office#readme
      Your data stays in ~/.ai-office, also after brew uninstall.
    EOS
  end

  test do
    assert_match "ai-office", shell_output("#{bin}/ai-office help")
    assert_match version.to_s, shell_output("#{bin}/ai-office version")
  end
end
