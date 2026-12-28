# The front-page GIF: `hackamore demo` playing the session that ships, rendered by vhs in CI (.github/workflows/demo.yml).
# Only the terminal is drawn, and a session keeps only the app's window, so nothing else on a Mac can be in a frame.
Output demo/hackamore-demo.gif

Set Shell "bash"
Set FontSize 15
Set Width 1280
Set Height 760
Set Padding 24
Set TypingSpeed 40ms

Hide
Type "export PS1='% ' && alias hackamore='node bin/hackamore.mjs' && clear"
Enter
Show

Type "hackamore demo"
Sleep 400ms
Enter
Sleep 26s
