#!/usr/bin/perl
# Pane view for one subagent: follows LOG in a scrolling area and keeps an
# input line at the bottom; a line you enter is appended to INBOX.
use strict; use warnings; use Encode qw(decode encode);
my ($log, $inbox) = @ARGV;
die "usage: pane.pl LOG INBOX\n" unless defined $inbox;
$| = 1; binmode(STDOUT); binmode(STDIN);
my $tty = -t STDIN;
system('stty', '-echo', '-icanon', '-isig', 'min', '0', 'time', '0') if $tty;
my ($R, $C, $tiny) = (24, 80, 0);
my ($buf, $state, $resized, $used, $n, $res) = ('', 'live', 1, 0, 0, 0);   # state: live | done | gone
my ($fh, $part, @seen) = (undef, '');
$SIG{WINCH} = sub { $resized = 1 };
sub leave { print "\e[r\e[$R;1H\e[2K"; system('stty', 'sane') if $tty; exit 0 }
$SIG{TERM} = $SIG{HUP} = \&leave;

sub size { my $s = `stty size 2>/dev/null`; ($R, $C) = ($1, $2) if $s =~ /(\d+)\s+(\d+)/; $tiny = $R < 6 ? 1 : 0; $R = 6 if $R < 6; $C = 20 if $C < 20 }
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
sub input {
  return if $tiny;
  my $rule = "\e[2m" . ("\xe2\x94\x80" x $C) . "\e[0m";
  my $line;
  if ($state ne 'live') { $line = "\e[2m" . ($state eq 'done' ? 'finished' : 'session ended') . " \xc2\xb7 close this pane when you have read it\e[0m" }
  elsif ($buf eq '') { $line = "\e[36m\xe2\x80\xba\e[0m \e[2mmessage this subagent\e[0m\e[" . $R . ";3H" }
  else { my $t = decode('UTF-8', $buf, Encode::FB_DEFAULT); $t = substr($t, -($C - 3)) if length($t) > $C - 3; $line = "\e[36m\xe2\x80\xba\e[0m " . encode('UTF-8', $t) }
  print "\e[" . ($R - 1) . ";1H\e[2K$rule\e[$R;1H\e[2K$line";
}
sub frame { size(); print "\e[r\e[H\e[2J\e[3J" . ($tiny ? '' : "\e[1;" . ($R - 2) . "r"); ($used, $n, $res) = (0, 0, 0); show($_) for @seen; input() }
sub paint {
  my ($l) = @_; $n++;
  return "\e[1m$l\e[0m" if $n == 1;
  return "\e[2m$l\e[0m" if $n == 2;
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
  my ($l) = @_;
  # The mod strips these already; a second guard before paint adds its own colours.
  $l =~ s/\e[\]P_^X][^\a\e\n]*(?:\a|\e\\)?//g; $l =~ s/\e\[[0-?]*[ -\/]*[@-~]?//g; $l =~ s/\e[ -\/]*[0-~]?//g;
  { my $u = decode('UTF-8', $l, sub { '' }); $u =~ s/[\x{80}-\x{9f}]//g; $l = encode('UTF-8', $u) } $l =~ s/[\x00-\x08\x0b-\x1f\x7f]//g;
  my $w = cols(decode('UTF-8', $l, Encode::FB_DEFAULT)); my $need = $w ? int(($w - 1) / $C) + 1 : 1;
  my $out = paint($l);
  if ($tiny) { print "$out\n"; return }
  if ($used + $need <= $R - 2) { print "\e[" . ($used + 1) . ";1H$out"; $used += $need }
  else { $used = $R - 2; print "\e[" . ($R - 2) . ";1H\n$out" }
}
sub pull {
  if (!$fh) { return unless -e $log; open($fh, '<', $log) or do { undef $fh; return }; binmode($fh) }
  elsif (!-e $log) { $state = 'gone' if $state ne 'gone'; return 1 }
  seek($fh, 0, 1); my $got = 0;
  while (sysread($fh, my $chunk, 65536)) { $part .= $chunk; $got = 1 }
  while ($part =~ s/^([^\n]*)\n//) { push @seen, $1; shift @seen if @seen > 2000; show($1) }
  return $got;
}
sub key {
  my ($bytes) = @_;
  while (length $bytes) {
    if ($bytes =~ s/^\e\[[0-9;?]*[ -\/]*[@-~]// or $bytes =~ s/^\eO.// or $bytes =~ s/^\e//) { next }
    my $c = substr($bytes, 0, 1, ''); my $o = ord($c);
    if ($c eq "\r" or $c eq "\n") {
      (my $t = $buf) =~ s/^\s+|\s+$//g; $buf = '';
      if ($t ne '' and $state eq 'live') { if (open(my $in, '>>', $inbox)) { print $in "$t\n"; close $in } }
    }
    elsif ($o == 0x7f or $o == 0x08) { $buf =~ s/[\x00-\x7f\xc0-\xff][\x80-\xbf]*$// }
    elsif ($o == 0x15) { $buf = '' }
    elsif ($o == 0x09) { $buf .= ' ' }
    elsif ($o >= 0x20) { $buf .= $c if $state eq 'live' }
  }
}
while (1) {
  if ($resized) { $resized = 0; frame() }
  my $dirty = pull();
  my $rin = ''; vec($rin, fileno(STDIN), 1) = 1;
  if (select(my $rout = $rin, undef, undef, 0.1)) {
    my $r = sysread(STDIN, my $bytes, 4096);
    if (defined $r and $r > 0) { key($bytes); $dirty = 1 } elsif (defined $r and !$tty) { select(undef, undef, undef, 0.1) }
  }
  input() if $dirty;
}
