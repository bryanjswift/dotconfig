#!/usr/bin/perl
# The stand-in for every command the probe check lets bash run (issue #123).
# It records what bash ran and does nothing else, so a probe that names `rm`
# or `curl` never removes or fetches anything.
#
# Each command in the stand-in directory is a symbolic link to this file, so
# the command's name is the link's name. The shell functions that override
# bash's builtins call this file directly, with the builtin's name first.
#
# It writes one JSON file to $PORTCULLIS_PROBE_LOG with:
#   argv: the name and arguments, as byte strings;
#   env:  the whole environment;
#   fds:  each open file descriptor, with its mode, its path and status
#         flags (F_GETFL) when it has a path, and for descriptor 0, when
#         it's a pipe or a heredoc's temporary file, what can be read from
#         it;
#   wrote: what it writes to its standard output, when it writes anything.
#
# Like the builtin, `echo` writes its arguments, so a probe such as
# `` `echo rm` -rf x `` runs `rm` as bash would. `read` and `false` exit 1 so
# that loops reading input end; every other command exits 0.

use strict;
use warnings;
use Fcntl qw(F_GETFL);
use File::Basename qw(basename);
use JSON::PP ();
use POSIX ();

# fcntl(2) command that gives a descriptor's path on macOS.
my $F_GETPATH = 50;
my $MAXPATHLEN = 1024;
# The highest descriptor the stand-in looks at.
my $MAX_FD = 255;
# How long reading descriptor 0 may take, in seconds.
my $READ_TIMEOUT_S = 5;

my @argv = @ARGV;
my $name = basename($0);
if ($name eq 'recorder.pl') {
  $name = shift @argv;
}

# List the open descriptors before opening anything, so the stand-in's own
# descriptors aren't among them.
my @open;
for my $fd (0 .. $MAX_FD) {
  my @stat = POSIX::fstat($fd);
  push @open, [$fd, $stat[2]] if @stat;
}

my @fds;
for my $entry (@open) {
  my ($fd, $mode) = @$entry;
  my $record = {fd => $fd, mode => $mode + 0};
  my $dup = POSIX::dup($fd);
  if (defined $dup) {
    my $handle;
    if (open($handle, '<&=', $dup) || open($handle, '>&=', $dup)) {
      my $buffer = "\0" x $MAXPATHLEN;
      my $flags = fcntl($handle, F_GETFL, 0);
      if (defined $flags && defined fcntl($handle, $F_GETPATH, $buffer)) {
        $buffer =~ s/\0.*//s;
        $record->{path} = $buffer;
        $record->{flags} = $flags + 0;
      }
      close($handle);
    } else {
      POSIX::close($dup);
    }
  }
  if ($fd == 0 && is_stream($mode, $record->{path})) {
    $record->{content} = read_all();
  }
  push @fds, $record;
}

# Whether descriptor 0 is a pipe or socket, or a heredoc's temporary file,
# named with command-records.ts's HEREDOC_FILE_PREFIX.
sub is_stream {
  my ($mode, $path) = @_;
  return 1 if POSIX::S_ISFIFO($mode) || ($mode & 0170000) == 0140000;
  return defined $path && basename($path) =~ /^sh-thd/;
}

sub read_all {
  my $content = '';
  eval {
    local $SIG{ALRM} = sub { die "timed out\n" };
    alarm $READ_TIMEOUT_S;
    local $/;
    my $read = <STDIN>;
    $content = $read if defined $read;
    alarm 0;
  };
  return $content;
}

my $wrote = '';
if ($name eq 'echo') {
  my @words = @argv;
  my $newline = 1;
  while (@words && $words[0] =~ /^-[neE]+$/) {
    $newline = 0 if $words[0] =~ /n/;
    shift @words;
  }
  $wrote = join(' ', @words) . ($newline ? "\n" : '');
}

my $log = $ENV{PORTCULLIS_PROBE_LOG} or die "PORTCULLIS_PROBE_LOG is not set\n";
my $file = sprintf('%s/%d-%d.json', $log, $$, int(rand(1_000_000_000)));
open(my $out, '>', $file) or die "can't write $file: $!\n";
print $out JSON::PP->new->ascii->canonical->encode({
  argv => [$name, @argv],
  env => {%ENV},
  fds => \@fds,
  ($wrote eq '' ? () : (wrote => $wrote)),
});
close($out) or die "can't write $file: $!\n";

print $wrote;

exit(($name eq 'read' || $name eq 'false') ? 1 : 0);
