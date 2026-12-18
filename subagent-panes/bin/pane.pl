#!/usr/bin/perl
# Pane view for one subagent: follows LOG in a scrolling area and keeps an
# input line at the bottom; a line you enter is appended to INBOX.
use strict; use warnings; use Encode qw(decode encode); use File::Copy (); use MIME::Base64 ();
my ($log, $inbox) = @ARGV;
die "usage: pane.pl LOG INBOX\n" unless defined $inbox;
$| = 1; binmode(STDOUT); binmode(STDIN);
my $tty = -t STDIN;
system('stty', '-echo', '-icanon', '-isig', '-iexten', 'min', '0', 'time', '0') if $tty;   # -iexten: Ctrl+V reaches the viewer
my ($R, $C, $tiny, $H) = (24, 80, 0, 20);   # $H: rows of the scrolling area
my ($lastg, $lastneed, $name) = (undef, 0, defined $ARGV[2] ? $ARGV[2] : '');
$name =~ s/[\x00-\x1f\x7f]//g; ($name) = $name =~ /^(\S*)/; { my $u = decode('UTF-8', $name, Encode::FB_DEFAULT); $name = encode('UTF-8', substr($u, 0, 30)) }
my $ask = $name ne '' ? "Message \@$name\xe2\x80\xa6" : 'message this subagent';
my ($t0, $tend, $tok, $tick, $last) = (undef, undef, 0, 0, '');   # status row: first seen, finished at, tokens, last drawn second, last status text
my ($buf, $state, $resized, $used, $n, $res) = ('', 'live', 1, 0, 0, 0);   # state: live | done | gone
my ($fh, $part, @seen) = (undef, '');
my ($where, $foot) = ('', 0);   # the footer under the input line (directory, branch, changes), and its rows once there is one: itself, and a rule above it where the pane has the height
my (%below, $sending);   # rows shown under each one-row group line still on screen; a typed message not yet in the log
# Images pasted with Ctrl+V and not sent yet, by number (each a file beside the inbox), how many were pasted, and a word about the last paste.
my %img; my ($imgn, $hint) = (0, '');
# Thumbnails under a sent line that names images: drawn where the terminal takes the kitty graphics protocol (Rex, kitty, Ghostty),
# not under tmux. They are text (the protocol's Unicode placeholders), so they stay with their lines in the scrollback; $gfx 1
# places them on the screen instead, where they are lost once scrolled away. SUBAGENT_PANES_IMAGES=on, placed or off decides instead.
# %thumb: each image's PNG (base64), width and height, or 0; @made: the files made for it.
my $gfx = (!defined $ENV{TMUX} and ((($ENV{TERM_PROGRAM} // '') =~ /^(?:rex|ghostty)$/i) or defined $ENV{KITTY_WINDOW_ID} or ($ENV{TERM} // '') =~ /kitty/)) ? 2 : 0;
$gfx = { on => 2, placed => 1, off => 0 }->{$ENV{SUBAGENT_PANES_IMAGES}} if ($ENV{SUBAGENT_PANES_IMAGES} // '') =~ /^(?:on|placed|off)$/;
my (%thumb, @made);
# The marks that number a placeholder's row (kitty's rowcolumn-diacritics, the first of them).
my @dia = (0x305, 0x30d, 0x30e, 0x310, 0x312, 0x33d, 0x33e, 0x33f, 0x346, 0x34a, 0x34b, 0x34c);
$SIG{WINCH} = sub { $resized = 1 };
# What is drawn is gathered and written once a pass, as one synchronized update: the terminal never shows a row half drawn.
my ($o, $lastin) = ('', '');
sub out { $o .= $_[0] }
sub flush { return if $o eq ''; print $tiny ? $o : "\e[?2026h$o\e[?2026l"; $o = '' }
sub leave { unlink values %img, @made; out("\e_Ga=d,d=A,q=2\e\\") if $gfx; flush(); print "\e[r\e[$R;1H\e[2K"; system('stty', 'sane') if $tty; exit 0 }
$SIG{TERM} = $SIG{HUP} = \&leave;

sub size { my $s = `stty size 2>/dev/null`; ($R, $C) = ($1, $2) if $s =~ /(\d+)\s+(\d+)/; $tiny = $R < 6 ? 1 : 0; $R = 6 if $R < 6; $C = 20 if $C < 20; $foot = ($tiny or $where eq '') ? 0 : $R >= 9 ? 2 : 1; $H = $R - 2 - ($tiny ? 0 : 1) - $foot }
sub dur { my $s = int($_[0]); $s < 60 ? "${s}s" : $s < 3600 ? sprintf('%dm %02ds', $s / 60, $s % 60) : sprintf('%dh %02dm', $s / 3600, ($s % 3600) / 60) }
sub tokfmt { my $n = $_[0]; $n >= 1e6 ? sprintf('%.1fM', $n / 1e6) : $n >= 1000 ? sprintf('%.1fk', $n / 1000) : $n }
# The row above the rule: how long the subagent has run and its tokens; dim once it has finished.
sub status {
  return if $tiny or !defined $t0;
  my $over = $state ne 'live';
  my $end = defined $tend ? $tend : time;
  my $text = $over ? ($state eq 'done' ? 'Done in ' : 'Stopped after ') . dur($end - $t0) . ($tok ? " \xc2\xb7 " . tokfmt($tok) . ' tokens' : '')
    : "\xe2\x9c\xbb Working\xe2\x80\xa6 (" . dur($end - $t0) . ($tok ? " \xc2\xb7 \xe2\x86\x93 " . tokfmt($tok) . ' tokens' : '') . ')';
  $text = decode('UTF-8', $text, Encode::FB_DEFAULT); $text = substr($text, 0, $C - 1) . "\x{2026}" if length($text) > $C; my $short = length($text) < $C; $text = encode('UTF-8', $text);
  $tick = int(time);
  return if $text eq $last and $over;
  $last = $text;
  out("\e7\e[" . ($R - 2 - $foot) . ";1H\e[" . ($over ? '2' : '33') . "m$text\e[0m" . ($short ? "\e[K" : '') . "\e8");
}
# A line's width in terminal columns: wide East Asian characters and emoji count 2, combining marks 0.
sub cols {
  my $w = 0;
  for my $c (map { ord } split //, $_[0]) {
    next if $c >= 0x300 && $c <= 0x36f or $c == 0x200b;
    $w += ($c >= 0x1100 && $c <= 0x115f) || ($c >= 0x2e80 && $c <= 0xa4cf) || ($c >= 0xac00 && $c <= 0xd7a3) || ($c >= 0xf900 && $c <= 0xfaff)
      || ($c >= 0xfe30 && $c <= 0xfe6f) || ($c >= 0xff00 && $c <= 0xff60) || ($c >= 0xffe0 && $c <= 0xffe6) || ($c >= 0x1f300 && $c <= 0x1f64f)
      || ($c >= 0x1f900 && $c <= 0x1f9ff) || ($c >= 0x20000 && $c <= 0x3fffd) ? 2 : 1;
  }
  $w
}
# The footer, in a statusline's colours: the directory cyan, the branch sign pink and its name green, changes yellow,
# commits ahead green and behind red, indented to the input's text. Too wide for the pane, the directory loses its start; the branch is cut last.
sub foot {
  my $u = decode('UTF-8', $where, Encode::FB_DEFAULT); my $max = $C - 3;
  my ($dir, $git) = $u =~ /^(.*?)\s*(\x{2387} .*)$/s ? ($1, $2) : ($u, '');
  if (cols($git) > $max) { $dir = ''; chop $git while $git ne '' and cols($git) > $max - 1; $git .= "\x{2026}" }
  my $room = $max - cols($git) - ($git ne '' ? 2 : 0);
  if (cols($dir) > $room) { if ($room < 4) { $dir = '' } else { substr($dir, 0, 1, '') while cols($dir) > $room - 1; $dir = "\x{2026}$dir" } }
  my ($i, @g) = (0);
  for my $t (split / /, $git) {
    my $c = $i == 0 ? '95' : $i == 1 ? '32' : $t =~ /^\x{b1}/ ? '33' : $t =~ /^\x{2191}/ ? '32' : $t =~ /^\x{2193}/ ? '31' : '2';
    my $p = "\e[" . $c . "m" . encode('UTF-8', $t) . "\e[0m";
    # The sign sits against the branch name, as in Claude Code's statusline.
    if ($i == 1) { $g[0] .= $p } else { push @g, $p } $i++;
  }
  join('  ', grep { $_ ne '' } ($dir ne '' ? "\e[36m" . encode('UTF-8', $dir) . "\e[0m" : ''), join(' ', @g));
}
sub input {
  return if $tiny;
  status();
  my $ir = $R - $foot; my $ft = $foot ? foot() : '';
  my $rule = "\e[2m" . ("\xe2\x94\x80" x $C) . "\e[0m";
  my $line;
  if ($state ne 'live') { $line = "\e[2m" . ($state eq 'done' ? 'finished' : 'session ended') . " \xc2\xb7 close this pane when you have read it\e[0m" }
  elsif ($buf eq '') { $line = "\e[36m\xe2\x80\xba\e[0m \e[2m" . ($hint ne '' ? $hint : $sending ? "sending\xe2\x80\xa6" : $ask) . "\e[0m\e[" . $ir . ";3H" }
  else { my $t = decode('UTF-8', $buf, Encode::FB_DEFAULT); $t = substr($t, -($C - 3)) if length($t) > $C - 3; $line = "\e[36m\xe2\x80\xba\e[0m " . encode('UTF-8', $t) }
  # Drawn again only when it has changed.
  return if $lastin eq $rule . $line . $ft;
  $lastin = $rule . $line . $ft;
  out("\e[" . ($ir - 1) . ";1H$rule" . ($foot == 2 ? "\e[" . ($R - 1) . ";1H$rule" : '') . ($foot ? "\e[$R;1H\e[2K  $ft" : '') . "\e[$ir;1H\e[2K$line");
}
sub frame { size(); out(($gfx ? "\e_Ga=d,d=A,q=2\e\\" : '') . "\e[r\e[H\e[2J\e[3J" . ($tiny ? '' : "\e[1;" . $H . "r")); ($used, $n, $res) = (0, 0, 0); ($last, $lastg, $lastin) = ('', undef, ''); %below = (); replay($_) for @seen; input() }
# A group line: dim, with a failure count in red.
sub gpaint { my ($l) = @_; $res = 0; return "\e[2m$1\e[0m\e[31m$2\e[0m" if $l =~ /^(.*?)( \xc2\xb7 \d+ failed)$/; return "\e[33m$l\e[0m" if $l eq '  (queued)'; "\e[2m$l\e[0m" }
sub paint {
  my ($l) = @_; $n++;
  return "\e[1m$l\e[0m" if $n == 1;
  return "\e[2m$l\e[0m" if $n == 2;
  if ($l =~ /^\xe2\x94\x83(?: |$)/) { $res = 0; return "\e[2m$l\e[0m" }
  my $was = $res; $res = 0;
  if ($l =~ /^\xe2\x8f\xba ([\w-]+)(\(.*|)$/) { return "\e[32m\xe2\x8f\xba\e[0m \e[1m$1\e[0m$2" }
  return "\e[97m\xe2\x8f\xba\e[0m " . substr($l, 4) if $l =~ /^\xe2\x8f\xba /;
  if ($l =~ /^  \xe2\x8e\xbf  (?:[\w-]+(?:\(.*?\))?: )?Error/) { $res = 1; return "\e[31m$l\e[0m" }
  if ($l =~ /^  \xe2\x8e\xbf/) { $res = 1; return "\e[2m$l\e[0m" }
  if ($was and $l =~ /^     \S/) { $res = 1; return "\e[2m$l\e[0m" }
  if ($l =~ /^\xe2\x9c\x93/) { $state = 'done'; return "\e[32m$l\e[0m" }
  if ($l =~ /^\xe2\x9c\x97/) { $state = 'done'; return "\e[31m$l\e[0m" }
  return "\e[36m$l\e[0m" if $l =~ /^> /;
  return "\e[2m$l\e[0m" if $l =~ /^\s+\(/;
  return $l;
}
sub show {
  my ($l, $gid, $raw) = @_;   # $raw: what to write for the line, as it is (a thumbnail's row)
  # The mod strips these already; a second guard before paint adds its own colours.
  $l =~ s/\e[\]P_^X][^\a\e\n]*(?:\a|\e\\)?//g; $l =~ s/\e\[[0-?]*[ -\/]*[@-~]?//g; $l =~ s/\e[ -\/]*[0-~]?//g;
  { my $u = decode('UTF-8', $l, sub { '' }); $u =~ s/[\x{80}-\x{9f}]//g; $l = encode('UTF-8', $u) } $l =~ s/[\x00-\x08\x0b-\x1f\x7f]//g;
  my $w = cols(decode('UTF-8', $l, Encode::FB_DEFAULT)); my $need = $w ? int(($w - 1) / $C) + 1 : 1;
  $sending = 0 if $l =~ /^> /;
  my $out = defined $raw ? $raw : defined $gid ? gpaint($l) : paint($l);
  ($lastg, $lastneed) = ($gid, $need);
  for (keys %below) { $below{$_} += $need; delete $below{$_} if $below{$_} >= $H }
  if (defined $gid) { if ($need == 1) { $below{$gid} = 0 } else { delete $below{$gid} } }
  if ($tiny) { out("$out\n"); return }
  # Below the last line while there is room; a line too long for what is left scrolls the area as it wraps.
  if ($used < $H) { out("\e[" . ($used + 1) . ";1H$out"); $used += $need; $used = $H if $used > $H }
  else { out("\e[" . $H . ";1H\n$out") }
}
# An image as a PNG no larger than $max pixels a side: on a Mac one made from it (whatever its kind), elsewhere the image
# itself when it is a PNG of a size to send. Answers its base64, width and height, or 0.
sub png {
  my ($k, $kind, $max, $limit) = @_;
  return $thumb{"$k $kind"} if exists $thumb{"$k $kind"};
  $thumb{"$k $kind"} = 0;
  return 0 unless $inbox =~ /^(.*)\.in$/s;
  my $base = $1;
  my ($src) = grep { -f } map { "$base.img$k.$_" } qw(png jpg jpeg gif webp);
  return 0 unless defined $src;
  my $png = $src;
  if ($^O eq 'darwin') {
    $png = "$base.img$k.$kind.png"; push @made, $png;
    system('/bin/sh', '-c', '/usr/bin/sips -Z "$3" -s format png "$1" --out "$2" >/dev/null 2>&1', 'sh', $src, $png, $max) unless -s $png;
  }
  return 0 unless $png =~ /\.png$/ and -s $png and -s _ <= $limit and open(my $f, '<', $png);
  binmode $f; my $d = do { local $/; <$f> }; close $f;
  return 0 unless defined $d and length $d > 24 and substr($d, 0, 8) eq "\x89PNG\r\n\x1a\n";
  my ($w, $h) = unpack('NN', substr($d, 16, 8));
  return 0 unless $w and $h;
  $thumb{"$k $kind"} = [MIME::Base64::encode_base64($d, ''), $w, $h];
}
# The columns and rows a picture takes within a box, a cell being taken as twice as tall as wide.
sub fit {
  my ($t, $maxc, $maxr) = @_;
  my $r = $maxr; my $c = int($r * 2 * $t->[1] / $t->[2] + 0.5) || 1;
  if ($c > $maxc) { $c = $maxc; $r = int($c * $t->[2] / $t->[1] / 2 + 0.5) || 1 }
  ($c, $r);
}
# A picture's data in the kitty graphics protocol, under the keys given: sent in pieces, and never answered (q=2).
sub gsend {
  my ($t, $keys) = @_;
  my ($b, $first, $seq) = ($t->[0], 1, '');
  while (length $b) { my $part = substr($b, 0, 4096, ''); $seq .= "\e_G" . ($first ? "$keys,f=100,q=2," : '') . 'm=' . (length $b ? 1 : 0) . ";$part\e\\"; $first = 0 }
  $seq;
}
# Under a sent line, a thumbnail for each image it names. As text: the picture is sent under the image's number, and rows of
# the placeholder character in that number's colour show it, so it scrolls and stays with its lines. Placed: blank rows are
# taken as lines are, and the picture is put on them.
sub thumbs {
  my ($l) = @_;
  return if $tiny or !$gfx or $H < 6;
  my %done;
  for my $k ($l =~ /\[Image #(\d+)\]/g) {
    next if $done{$k}++ or $k < 1 or $k > 255;
    my $t = png($k, 'thumb', 320, 1_500_000) or next;
    my ($c, $r) = fit($t, $C - 4, $H >= 12 ? 6 : 3);
    if ($gfx == 2) {
      out(gsend($t, "a=T,U=1,i=$k,c=$c,r=$r"));
      for my $i (0 .. $r - 1) { show('', undef, "  \e[38;5;" . $k . 'm' . encode('UTF-8', chr(0x10EEEE) . chr($dia[$i]) . chr($dia[0]) . (chr(0x10EEEE) x ($c - 1))) . "\e[39m") }
    }
    else { show('') for 1 .. $r; out("\e7\e[" . ($used - $r + 1) . ";3H" . gsend($t, "a=T,C=1,c=$c,r=$r") . "\e8") }
  }
}
# The task block: each line wrapped at the pane width behind a bar, the block cut to 8 display rows.
sub wrap {
  my ($t, $w) = @_; my ($cur, $cw, @rows) = ('', 0);
  for my $ch (split //, decode('UTF-8', $t, Encode::FB_DEFAULT)) {
    my $x = cols($ch);
    if ($cw + $x > $w and $cw > 0) { push @rows, $cur; ($cur, $cw) = ('', 0) }
    $cur .= $ch; $cw += $x;
  }
  push @rows, $cur;
  map { encode('UTF-8', $_) } @rows;
}
sub block {
  my $w = $C - 2; my @rows;
  for my $l (@_) {
    $l =~ s/\e[\]P_^X][^\a\e\n]*(?:\a|\e\\)?//g; $l =~ s/\e\[[0-?]*[ -\/]*[@-~]?//g; $l =~ s/\e[ -\/]*[0-~]?//g;
    { my $u = decode('UTF-8', $l, sub { '' }); $u =~ s/[\x{80}-\x{9f}]//g; $l = encode('UTF-8', $u) } $l =~ s/[\x00-\x08\x0b-\x1f\x7f]//g;
    (my $t = $l) =~ s/^\xe2\x94\x83 ?//;
    push @rows, map { "\xe2\x94\x83 $_" } wrap($t, $w);
  }
  splice(@rows, 7, @rows - 7, "\xe2\x94\x83 \xe2\x80\xa6 +" . (@rows - 7) . " lines") if @rows > 8;
  show($_) for @rows;
}
# A saved line: a group line (marker, id, space, text) or a plain one.
sub replay { my ($e) = @_; if (ref $e) { block(@$e) } elsif ($e =~ /^\x01(\S+) (.*)$/s) { show($2, $1) } else { show($e); thumbs($e) if $e =~ /^> / } }
# A group line: replaces the last line with its id, in place when that is the last one shown.
sub group {
  my ($id, $text) = @_;
  my $entry = "\x01$id $text";
  my ($i) = grep { index($seen[$_], "\x01$id ") == 0 } reverse 0 .. $#seen;
  if (!defined $i) { push @seen, $entry; shift @seen if @seen > 2000; replay($entry); return }
  $seen[$i] = $entry;
  return if $tiny;
  # Its rows (more than one when it wraps) are the last ones used: erased and written again, the rest untouched.
  if ($i == $#seen and defined $lastg and $lastg eq $id and $lastneed >= 1 and $lastneed <= $used) {
    my $keep = $n; out("\e[" . ($used - $_) . ";1H\e[2K") for 0 .. $lastneed - 1; $used -= $lastneed; $below{$_} -= $lastneed for keys %below; show($text, $id); $n = $keep; return
  }
  # Further up but still on screen, one row before and after (a typed message's line under it): written over where it is.
  if (defined $below{$id} and $used - $below{$id} >= 1 and $text !~ /[\x00-\x1f\x7f]/ and cols(decode('UTF-8', $text, Encode::FB_DEFAULT)) <= $C) {
    my $keep = $res; my $out = gpaint($text); $res = $keep;
    out("\e7\e[" . ($used - $below{$id}) . ";1H\e[2K$out\e8"); return
  }
  frame();
}
sub pull {
  if (!$fh) { return unless -e $log; open($fh, '<', $log) or do { undef $fh; return }; binmode($fh); $t0 = time unless defined $t0 }
  elsif (!-e $log) { $state = 'gone' if $state ne 'gone'; return 1 }
  seek($fh, 0, 1); my $got = 0;
  while (sysread($fh, my $chunk, 65536)) { $part .= $chunk; $got = 1 }
  my @blk;
  my $flush = sub { if (@blk) { push @seen, [@blk]; shift @seen if @seen > 2000; block(@blk); @blk = () } };
  while ($part =~ s/^([^\n]*)\n//) {
    my $ln = $1;
    if ($ln =~ /^\xe2\x94\x83(?: |$)/) { push @blk, $ln; next }
    $flush->();
    if ($ln =~ /^\x02/) {
      $tok = $1 if $ln =~ /^\x02tokens (\d+)\s*$/;
      if ($ln =~ /^\x02where (.*?)\s*$/) {
        my $w = $1; $w =~ s/[\x00-\x1f\x7f]//g; { my $u = decode('UTF-8', $w, sub { '' }); $u =~ s/[\x{80}-\x{9f}]//g; $w = encode('UTF-8', $u) }
        # The first one takes a row from the scrolling area: drawn anew, once.
        if ($w ne '') { my $new = !$foot && !$tiny; $where = $w; frame() if $new }
      }
      next
    }
    if ($ln =~ /^\x01(\S+) (.*)$/s) { group($1, $2); next }
    push @seen, $ln; shift @seen if @seen > 2000; show($ln); thumbs($ln) if $ln =~ /^> /;
  }
  $flush->();
  return $got;
}
# Writes the clipboard's image to a file as PNG: true when there was one. SUBAGENT_PANES_PASTE names a command to do it
# instead (the path is its argument); else AppleScript on a Mac, wl-paste or xclip elsewhere.
sub clip {
  my ($path) = @_;
  my $own = $ENV{SUBAGENT_PANES_PASTE};
  if (defined $own and $own ne '') { system('/bin/sh', '-c', $own . ' "$1" >/dev/null 2>&1', 'sh', $path) }
  elsif ($^O eq 'darwin') {
    # PNG as it is; a TIFF (what some apps copy) is converted.
    for my $kind (['PNGf', $path], ['TIFF', "$path.tiff"]) {
      system('/bin/sh', '-c', 'exec /usr/bin/osascript -e "on run argv" -e "set d to the clipboard as ' . "\xc2\xab" . 'class $1' . "\xc2\xbb" . '" -e "set f to open for access POSIX file (item 1 of argv) with write permission" -e "set eof f to 0" -e "write d to f" -e "close access f" -e "end run" "$2" >/dev/null 2>&1', 'sh', $kind->[0], $kind->[1]);
      last if -s $path;
      if (-s "$path.tiff") { system('/bin/sh', '-c', '/usr/bin/sips -s format png "$1" --out "$2" >/dev/null 2>&1', 'sh', "$path.tiff", $path) }
      unlink "$path.tiff";
    }
  }
  else { system('/bin/sh', '-c', '{ wl-paste -t image/png || xclip -selection clipboard -t image/png -o; } > "$1" 2>/dev/null', 'sh', $path) }
  return 1 if -s $path;
  unlink $path; 0;
}
# Ctrl+V: the clipboard's image becomes a file beside the inbox and [Image #N] in the line; the mod hands the file to the subagent.
sub paste {
  return unless $state eq 'live' and $inbox =~ /^(.*)\.in$/s;
  my $path = "$1.img" . ($imgn + 1) . '.png';
  if (clip($path)) { $imgn++; chmod 0600, $path; $img{$imgn} = $path; $buf .= ($buf =~ /(?:^|\s)$/ ? '' : ' ') . "[Image #$imgn] " }
  else { $hint = 'no image on the clipboard' }
}
# An image file's path in the line (what a terminal pastes for a copied or dropped image) becomes a mark as well: the
# file is copied beside the inbox, so it is there for as long as the pane is, whatever becomes of the original.
sub mark {
  my ($raw, $base) = @_;
  my $p = $raw;
  if ($p =~ /^'(.*)'$/s or $p =~ /^"(.*)"$/s) { $p = $1 } else { $p =~ s/\\(.)/$1/g }
  $p =~ s/^~\//$ENV{HOME}\// if defined $ENV{HOME};
  return $raw unless $p =~ m{^/} and $p =~ /\.(png|jpe?g|gif|webp)$/i;
  my $to = "$base.img" . ($imgn + 1) . '.' . lc $1;
  return $raw unless -f $p and -s _ and -s _ <= 20 * 1024 * 1024 and File::Copy::copy($p, $to);
  $imgn++; chmod 0600, $to; $img{$imgn} = $to;
  "[Image #$imgn]";
}
sub marks {
  return unless $state eq 'live' and $inbox =~ /^(.*)\.in$/s;
  my $base = $1;
  $buf =~ s{(?<!\S)('[^']+'|"[^"]+"|(?:\\.|[^\s\\'"])+)(?!\S)}{mark($1, $base)}ge;
  $buf .= ' ' if $buf =~ /\[Image #\d+\]$/;
}
sub key {
  my ($bytes) = @_;
  $hint = '';
  while (length $bytes) {
    if ($bytes =~ s/^\e\[[0-9;?]*[ -\/]*[@-~]// or $bytes =~ s/^\eO.// or $bytes =~ s/^\e//) { next }
    my $c = substr($bytes, 0, 1, ''); my $o = ord($c);
    if ($c eq "\r" or $c eq "\n") {
      marks();
      (my $t = $buf) =~ s/^\s+|\s+$//g; $buf = '';
      # The images still named in the line go with it (a unit separator before each path); the others are dropped.
      my $with = '';
      for my $k (sort { $a <=> $b } keys %img) { if (index($t, "[Image #$k]") >= 0) { $with .= "\x1f$img{$k}" } else { unlink $img{$k} } }
      %img = ();
      if ($t ne '' and $state eq 'live') { if (open(my $in, '>>', $inbox)) { print $in "$t$with\n"; close $in; $sending = 1 } }
    }
    elsif ($o == 0x16) { paste() }
    # An image's mark goes whole.
    elsif ($o == 0x7f or $o == 0x08) { $buf =~ s/\[Image #\d+\] ?$// or $buf =~ s/[\x00-\x7f\xc0-\xff][\x80-\xbf]*$// }
    elsif ($o == 0x15) { $buf = '' }
    elsif ($o == 0x09) { $buf .= ' ' }
    elsif ($o >= 0x20) { $buf .= $c if $state eq 'live' and $o != 0x7f }
  }
  marks();
}
while (1) {
  if ($resized) { $resized = 0; frame() }
  my $dirty = pull();
  if ($state ne 'live' and !defined $tend) { $tend = time; $dirty = 1 }
  if (int(time) != $tick) { status() }
  flush();
  my $rin = ''; vec($rin, fileno(STDIN), 1) = 1;
  if (select(my $rout = $rin, undef, undef, 0.1)) {
    my $r = sysread(STDIN, my $bytes, 4096);
    if (defined $r and $r > 0) { key($bytes); $dirty = 1 } elsif (defined $r and !$tty) { select(undef, undef, undef, 0.1) }
  }
  input() if $dirty;
  flush();
}
