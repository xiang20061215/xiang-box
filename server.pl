#!/usr/bin/perl
# 祥盒子 XiangBox：个人文件传输 + 网盘 + 工具箱（纯 Perl，无外部模块依赖）
# 配置见 config.example（环境变量）。房间/中转文件都在 data/send 下，不对外提供静态访问。
use strict;
use warnings;
use IO::Socket::INET;
use Fcntl qw(:flock);
use Socket qw(IPPROTO_TCP TCP_NODELAY);
my $ROOT=$ENV{XIANG_BOX_ROOT}||do{my $d=$0;$d=~s{/[^/]+\z}{};$d eq $0?".":$d};
my $APP_NAME=$ENV{XIANG_BOX_APP_NAME}||"祥盒子 XiangBox";
my $OWNER_NAME=$ENV{XIANG_BOX_OWNER_NAME}||"";
my $EXT_LINK_URL=$ENV{XIANG_BOX_EXT_LINK_URL}||"";
my $EXT_LINK_LABEL=$ENV{XIANG_BOX_EXT_LINK_LABEL}||"外部链接";
for my $v($APP_NAME,$OWNER_NAME,$EXT_LINK_URL,$EXT_LINK_LABEL){$v=~s/["<>\\]//g;}
my $DATA="$ROOT/data";
my $SEND_DIR="$DATA/send";
my $DRIVE_DIR="$DATA/drive";
my $PORT=int($ENV{PORT}||$ENV{XIANG_BOX_PORT}||8080);
my $MAX_SEND_FILE=10*1024*1024*1024;   # 单个中转文件最大 10GB
my $RELAY_QUOTA=10*1024*1024*1024;     # 全部房间中转文件总配额 10GB
my $RELAY_MIN_FREE=2*1024*1024*1024;   # 中转后服务器至少保留 2GB 空闲
my $MAX_PENDING_RELAY=10;               # 待下载中转/离线文件上限
my $OFFLINE_TTL=86400;                  # 离线文件/文字保留 24 小时
my $DRIVE_QUOTA=8*1024*1024*1024;      # 私人网盘总配额 8GB（与中转共享 10GB 总量+2GB 空闲保护）
my $RELAY_CHUNK=4*1024*1024;           # 中转分块大小：边传边下的粒度，4MB 在 10MB/s 下约 0.4 秒一块
my $AUTO_CODE="000000";     # 固定自动房间：打开页面即配对，无配对码（内部标识，不展示给用户）
my $PEER_STALE=60;          # 超过 60 秒没轮询的设备视为已离开，槽位可回收
my $ROOM_PAIRED_TTL=7200;   # 自动房间文件保留时长（活动时续期）
my $RELAY_TTL=86400;        # 中转/离线文件保留 24 小时（断点续传窗口）
my $MAX_PAYLOAD=65536;
sub ensure_dirs{mkdir $DATA unless -d $DATA;mkdir $SEND_DIR unless -d $SEND_DIR;mkdir $DRIVE_DIR unless -d $DRIVE_DIR;}
sub slurp{my($f)=@_;open my $fh,"<",$f or return undef;binmode $fh;local $/;my $d=<$fh>;close $fh;return defined $d?$d:"";}
sub write_atomic{my($f,$content,$mode)=@_;ensure_dirs();my $tmp="$f.tmp.$$";open my $fh,">",$tmp or die "write $tmp: $!";binmode $fh;print $fh $content;close $fh or die "close $tmp: $!";chmod($mode,$tmp) if $mode;rename($tmp,$f) or die "rename $f: $!";}
sub rand_bytes{my($n)=@_;my $buf="";if(open my $fh,"<","/dev/urandom"){binmode $fh;my $got=read($fh,$buf,$n);close $fh;return $buf if defined $got&&$got==$n;}for(1..$n){$buf.=chr(int(rand(256)));}return $buf;}
sub rand_hex{my($n)=@_;return unpack("H*",rand_bytes($n));}
# 纯 Perl SHA-256（环境为 perl-base，无 Digest::SHA 模块）
my @K=(0x428a2f98,0x71374491,0xb5c0fbcf,0xe9b5dba5,0x3956c25b,0x59f111f1,0x923f82a4,0xab1c5ed5,0xd807aa98,0x12835b01,0x243185be,0x550c7dc3,0x72be5d74,0x80deb1fe,0x9bdc06a7,0xc19bf174,0xe49b69c1,0xefbe4786,0x0fc19dc6,0x240ca1cc,0x2de92c6f,0x4a7484aa,0x5cb0a9dc,0x76f988da,0x983e5152,0xa831c66d,0xb00327c8,0xbf597fc7,0xc6e00bf3,0xd5a79147,0x06ca6351,0x14292967,0x27b70a85,0x2e1b2138,0x4d2c6dfc,0x53380d13,0x650a7354,0x766a0abb,0x81c2c92e,0x92722c85,0xa2bfe8a1,0xa81a664b,0xc24b8b70,0xc76c51a3,0xd192e819,0xd6990624,0xf40e3585,0x106aa070,0x19a4c116,0x1e376c08,0x2748774c,0x34b0bcb5,0x391c0cb3,0x4ed8aa4a,0x5b9cca4f,0x682e6ff3,0x748f82ee,0x78a5636f,0x84c87814,0x8cc70208,0x90befffa,0xa4506ceb,0xbef9a3f7,0xc67178f2);
sub rotr{my($x,$n)=@_;return (($x>>$n)|($x<<(32-$n)))&0xffffffff;}
sub sha256_hex{my($msg)=@_;$msg="" unless defined $msg;my @h=(0x6a09e667,0xbb67ae85,0x3c6ef372,0xa54ff53a,0x510e527f,0x9b05688c,0x1f83d9ab,0x5be0cd19);
my $bitlen=length($msg)*8;$msg.="\x80";$msg.="\x00" while((length($msg)%64)!=56);$msg.=pack("NN",0,$bitlen);
for(my $off=0;$off<length($msg);$off+=64){my @w=unpack("N16",substr($msg,$off,64));
for(my $i=16;$i<64;$i++){my $s0=rotr($w[$i-15],7)^rotr($w[$i-15],18)^($w[$i-15]>>3);my $s1=rotr($w[$i-2],17)^rotr($w[$i-2],19)^($w[$i-2]>>10);$w[$i]=($w[$i-16]+$s0+$w[$i-7]+$s1)&0xffffffff;}
my($a,$b,$c,$d,$e,$f,$g,$hh)=@h;
for(my $i=0;$i<64;$i++){my $S1=rotr($e,6)^rotr($e,11)^rotr($e,25);my $ch=($e&$f)^((~$e)&$g);my $t1=($hh+$S1+$ch+$K[$i]+$w[$i])&0xffffffff;my $S0=rotr($a,2)^rotr($a,13)^rotr($a,22);my $maj=($a&$b)^($a&$c)^($b&$c);my $t2=($S0+$maj)&0xffffffff;$hh=$g;$g=$f;$f=$e;$e=($d+$t1)&0xffffffff;$d=$c;$c=$b;$b=$a;$a=($t1+$t2)&0xffffffff;}
@h=(($h[0]+$a)&0xffffffff,($h[1]+$b)&0xffffffff,($h[2]+$c)&0xffffffff,($h[3]+$d)&0xffffffff,($h[4]+$e)&0xffffffff,($h[5]+$f)&0xffffffff,($h[6]+$g)&0xffffffff,($h[7]+$hh)&0xffffffff);}
return join("",map{sprintf("%08x",$_)}@h);}
sub safe_eq{my($a,$b)=@_;return 0 unless defined $a&&defined $b&&length($a)==length($b);my $d=0;for(my $i=0;$i<length($a);$i++){$d|=ord(substr($a,$i,1))^ord(substr($b,$i,1));}return $d==0;}
sub json_escape{my($s)=@_;$s="" unless defined $s;$s=~s/\\/\\\\/g;$s=~s/"/\\"/g;$s=~s/\n/\\n/g;$s=~s/\r/\\r/g;$s=~s/\t/\\t/g;$s=~s/</\\u003c/g;$s=~s/>/\\u003e/g;$s=~s/&/\\u0026/g;$s=~s/([\x00-\x1f])/sprintf("\\u%04x",ord($1))/ge;return $s;}
sub json_str{return "\"".json_escape($_[0])."\"";}
sub utf8_bytes{my($cp)=@_;return chr($cp) if $cp<0x80;return chr(0xc0|($cp>>6)).chr(0x80|($cp&0x3f)) if $cp<0x800;return chr(0xe0|($cp>>12)).chr(0x80|(($cp>>6)&0x3f)).chr(0x80|($cp&0x3f)) if $cp<0x10000;return chr(0xf0|($cp>>18)).chr(0x80|(($cp>>12)&0x3f)).chr(0x80|(($cp>>6)&0x3f)).chr(0x80|($cp&0x3f));}
my($JSTR,$JPOS);
sub j_ws{while($JPOS<length($JSTR)&&substr($JSTR,$JPOS,1)=~/\s/){$JPOS++;}}
sub j_string{die "json" unless substr($JSTR,$JPOS,1) eq "\"";$JPOS++;my $out="";while($JPOS<length($JSTR)){my $c=substr($JSTR,$JPOS,1);$JPOS++;return $out if $c eq "\"";if($c eq "\\"){my $e=substr($JSTR,$JPOS,1);$JPOS++;if($e eq "n"){$out.="\n";}elsif($e eq "r"){$out.="\r";}elsif($e eq "t"){$out.="\t";}elsif($e eq "b"){$out.="\x08";}elsif($e eq "f"){$out.="\x0c";}elsif($e eq "u"){my $hex=substr($JSTR,$JPOS,4);$JPOS+=4;my $cp=hex($hex);if($cp>=0xd800&&$cp<=0xdbff&&substr($JSTR,$JPOS,2) eq "\\u"){$JPOS+=2;my $lo=hex(substr($JSTR,$JPOS,4));$JPOS+=4;$cp=0x10000+(($cp-0xd800)*0x400)+($lo-0xdc00);}$out.=utf8_bytes($cp);}else{$out.=$e;}}else{$out.=$c;}}die "json";}
sub j_value{j_ws();my $c=substr($JSTR,$JPOS,1);
if($c eq "{"){$JPOS++;my %o;j_ws();if(substr($JSTR,$JPOS,1) eq "}"){$JPOS++;return \%o;}while(1){j_ws();my $k=j_string();j_ws();die "json" unless substr($JSTR,$JPOS,1) eq ":";$JPOS++;$o{$k}=j_value();j_ws();my $d=substr($JSTR,$JPOS,1);$JPOS++;return \%o if $d eq "}";die "json" unless $d eq ",";}}
if($c eq "["){$JPOS++;my @a;j_ws();if(substr($JSTR,$JPOS,1) eq "]"){$JPOS++;return \@a;}while(1){push @a,j_value();j_ws();my $d=substr($JSTR,$JPOS,1);$JPOS++;return \@a if $d eq "]";die "json" unless $d eq ",";}}
return j_string() if $c eq "\"";
if(substr($JSTR,$JPOS,4) eq "true"){$JPOS+=4;return 1;}if(substr($JSTR,$JPOS,5) eq "false"){$JPOS+=5;return 0;}if(substr($JSTR,$JPOS,4) eq "null"){$JPOS+=4;return undef;}
if(substr($JSTR,$JPOS)=~/\A(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/){$JPOS+=length($1);return $1+0;}die "json";}
sub json_decode{my($s)=@_;return undef unless defined $s&&length($s);$JSTR=$s;$JPOS=0;my $v=eval{j_value()};return $@?undef:$v;}
sub with_lock{my($code)=@_;ensure_dirs();open my $lf,">>","$DATA/.lock" or die "lock: $!";flock($lf,LOCK_EX);my $r=eval{$code->()};my $err=$@;flock($lf,LOCK_UN);close $lf;die $err if $err;return $r;}
my %STATUS=(200=>"OK",201=>"Created",400=>"Bad Request",401=>"Unauthorized",403=>"Forbidden",404=>"Not Found",405=>"Method Not Allowed",409=>"Conflict",410=>"Gone",413=>"Payload Too Large",302=>"Found",429=>"Too Many Requests",500=>"Internal Server Error",507=>"Insufficient Storage");
sub sock_write_all{my($sock,$data)=@_;my $off=0;my $len=length($data);
while($off<$len){my $n=syswrite($sock,$data,$len-$off,$off);return 0 if !defined $n||$n==0;$off+=$n;}return 1;}
sub send_resp{my($sock,$code,$type,$body,$extra,$head_only)=@_;$body="" unless defined $body;my $res="HTTP/1.1 $code ".($STATUS{$code}||"OK")."\r\nContent-Type: $type\r\nContent-Length: ".length($body)."\r\nConnection: close\r\n";if($extra){for my $h(@$extra){$res.=$h."\r\n";}}$res.="\r\n";sock_write_all($sock,$res);sock_write_all($sock,$body) unless $head_only;}
sub send_json{my($sock,$code,$body)=@_;send_resp($sock,$code,"application/json; charset=utf-8",$body,["Cache-Control: no-store","X-Content-Type-Options: nosniff","Referrer-Policy: no-referrer"]);}
sub send_err{my($sock,$code,$msg)=@_;send_json($sock,$code,"{\"error\":".json_str($msg)."}");}
sub url_decode{my($s)=@_;$s="" unless defined $s;$s=~s/\+/ /g;$s=~s/%([0-9a-fA-F]{2})/chr(hex($1))/ge;return $s;}
sub parse_form{my($body)=@_;my %f;for my $pair(split(/&/,$body||"")){next unless length($pair);my($k,$v)=split(/=/,$pair,2);$f{url_decode($k)}=url_decode($v);}return \%f;}
sub trim{my($s)=@_;$s="" unless defined $s;$s=~s/\A\s+//;$s=~s/\s+\z//;return $s;}
sub pct_encode{my($s)=@_;$s=~s/([^A-Za-z0-9._~-])/sprintf("%%%02X",ord($1))/ge;return $s;}

# ---------- 传文件：房间 ----------
sub send_room_path{my($code)=@_;return "$SEND_DIR/room-$code.json";}
sub send_load_room{my($code)=@_;return undef unless $code=~/\A\d{6}\z/;my $raw=slurp(send_room_path($code));return undef unless defined $raw&&length($raw);my $r=json_decode($raw);return (ref($r) eq "HASH"&&$r->{code} eq $code)?$r:undef;}
sub send_room_json{my($r)=@_;
my $peers=join(",",map{"{\"token_hash\":".json_str($_->{token_hash}).",\"joined\":".int($_->{joined}||0).",\"slot\":".int($_->{slot}||0).",\"last_seen\":".int($_->{last_seen}||0).",\"device\":".json_str($_->{device}||"")."}"}@{$r->{peers}||[]});
my $msgs=join(",",map{"{\"seq\":".int($_->{seq}).",\"from\":".int($_->{from}).",\"payload\":".json_str($_->{payload})."}"}@{$r->{messages}||[]});
my $relays=join(",",map{"{\"id\":".json_str($_->{id}).",\"name\":".json_str($_->{name}).",\"size\":".int($_->{size}||0).",\"from\":".int($_->{from}||0).",\"created\":".int($_->{created}||0).",\"expires\":".int($_->{expires}||0).",\"ticket_hash\":".json_str($_->{ticket_hash}||"").",\"chunk_size\":".int($_->{chunk_size}||0).",\"chunks\":".int($_->{chunks}||0).",\"state\":".json_str($_->{state}||"ready").",\"have\":".json_str($_->{have}||"").",\"offline\":".int($_->{offline}||0).",\"from_dev\":".json_str($_->{from_dev}||"").",\"updated\":".int($_->{updated}||0).",\"last_modified\":".int($_->{last_modified}||0)."}"}@{$r->{relays}||[]});
my $texts=join(",",map{"{\"id\":".json_str($_->{id}).",\"from_dev\":".json_str($_->{from_dev}||"").",\"text\":".json_str($_->{text}||"").",\"created\":".int($_->{created}||0).",\"expires\":".int($_->{expires}||0)."}"}@{$r->{inbox_texts}||[]});
return "{\"code\":".json_str($r->{code}).",\"created\":".int($r->{created}||0).",\"expires\":".int($r->{expires}||0).",\"seq\":".int($r->{seq}||0).",\"peers\":[$peers],\"messages\":[$msgs],\"relays\":[$relays],\"inbox_texts\":[$texts]}";}
sub send_save_room{my($r)=@_;write_atomic(send_room_path($r->{code}),send_room_json($r),0600);}
sub send_relay_path{my($id)=@_;return undef unless defined $id&&$id=~/\A[0-9a-f]{24}\z/;return "$SEND_DIR/relay-$id.bin";}
sub send_delete_room{my($r)=@_;for my $relay(@{$r->{relays}||[]}){my $p=send_relay_path($relay->{id});unlink $p if $p;}unlink send_room_path($r->{code});}
sub send_find_relay{my($r,$id)=@_;for my $relay(@{$r->{relays}||[]}){return $relay if ($relay->{id}||"") eq $id;}return undef;}
sub send_prune_relays{my($r)=@_;my $now=time();my @keep;for my $relay(@{$r->{relays}||[]}){if($now>int($relay->{expires}||0)){my $p=send_relay_path($relay->{id});unlink $p if $p;}else{push @keep,$relay;}}$r->{relays}=\@keep;}
sub send_peer_index{my($r,$token)=@_;return -1 unless defined $token&&$token=~/\A[0-9a-f]{32}\z/;my $hash=sha256_hex($token);my $peers=$r->{peers}||[];for(my $i=0;$i<@$peers;$i++){return int($peers->[$i]{slot}//$i) if safe_eq($hash,$peers->[$i]{token_hash}||"");}return -1;}
sub send_peer_device{my($r,$me)=@_;for my $peer(@{$r->{peers}||[]}){return $peer->{device}||"" if int($peer->{slot}//-1)==$me;}return "";}
# 房间没人了：信令清掉；离线/中转文件（含没传完的，断点续传）保留 24 小时等设备回来
sub send_room_emptied{my($r)=@_;$r->{messages}=[];my @keep;for my $relay(@{$r->{relays}||[]}){if((($relay->{state}||"") eq "ready"||($relay->{state}||"") eq "uploading")&&time()<=int($relay->{expires}||0)){push @keep,$relay;}else{my $rp=send_relay_path($relay->{id});unlink $rp if $rp;}}$r->{relays}=\@keep;$r->{inbox_texts}=[grep{time()<=int($_->{expires}||0)}@{$r->{inbox_texts}||[]}];}
sub send_load_auto{my($code)=@_;return undef unless defined $code&&!ref($code)&&$code eq $AUTO_CODE;return send_load_room($AUTO_CODE);}
sub send_touch_peer{my($r,$me)=@_;my $now=time();my $dirty=0;for my $peer(@{$r->{peers}||[]}){if(int($peer->{slot}//-1)==$me&&$now-int($peer->{last_seen}||0)>=5){$peer->{last_seen}=$now;$dirty=1;}}if(int($r->{expires}||0)<$now+3600){$r->{expires}=$now+$ROOM_PAIRED_TTL;$dirty=1;}return $dirty;}
# 回收心跳过期的槽位；还有设备在时给它发 peer-left 让它重置连接。返回是否有变化。
sub send_prune_stale{my($r,$except)=@_;my $now=time();my @keep;my @gone;for my $peer(@{$r->{peers}||[]}){my $seen=int($peer->{last_seen}||$peer->{joined}||0);if(int($peer->{slot}//-1)!=$except&&$now-$seen>$PEER_STALE){push @gone,$peer;}else{push @keep,$peer;}}return 0 unless @gone;$r->{peers}=\@keep;
if(@keep){for my $g(@gone){send_append_msg($r,int($g->{slot}//0),"{\"kind\":\"peer-left\"}");}}
else{send_room_emptied($r);}
return 1;}
sub send_append_msg{my($r,$from,$payload)=@_;$r->{seq}=int($r->{seq}||0)+1;push @{$r->{messages}},{seq=>$r->{seq},from=>$from,payload=>$payload};while(@{$r->{messages}}>300){shift @{$r->{messages}};}return $r->{seq};}
sub send_rate_path{my($action,$ip)=@_;return "$SEND_DIR/.rate-".substr(sha256_hex("$action:".($ip||"unknown")),0,32);}
sub send_rate_over{my($action,$ip,$limit)=@_;my $raw=slurp(send_rate_path($action,$ip));return 0 unless defined $raw&&$raw=~/\A(\d+):(\d+)/;return ($1>=$limit&&time()-$2<600)?1:0;}
sub send_rate_bump{my($action,$ip)=@_;my $path=send_rate_path($action,$ip);my $raw=slurp($path);my($count,$start)=(0,time());if(defined $raw&&$raw=~/\A(\d+):(\d+)/&&time()-$2<600){($count,$start)=($1,$2);}write_atomic($path,($count+1).":$start",0600);}
sub send_cleanup{my($force)=@_;ensure_dirs();my $mark="$SEND_DIR/.cleanup";my $mtime=(stat($mark))[9]||0;return if !$force&&time()-$mtime<60;
open my $mf,">",$mark;close $mf if $mf;
with_lock(sub{drive_prune_locked();opendir my $dh,$SEND_DIR or return;my @files=readdir($dh);closedir $dh;my $now=time();
for my $f(@files){my $path="$SEND_DIR/$f";next unless -f $path;my $mt=(stat($path))[9]||0;
if($f=~/\Aroom-(\d{6})\.json\z/){my $r=send_load_room($1);if(!$r){unlink $path if $now-$mt>600;next;}
if($1 eq $AUTO_CODE){my $dirty=send_prune_stale($r,-1);my $before=@{$r->{relays}||[]};send_prune_relays($r);$dirty=1 if @{$r->{relays}}!=$before;send_save_room($r) if $dirty;}
elsif($now>int($r->{expires}||0)){send_delete_room($r);}
else{my $before=@{$r->{relays}||[]};send_prune_relays($r);send_save_room($r) if @{$r->{relays}}!=$before;}}
elsif($f=~/\Arelay-([0-9a-f]{24})\.bin\z/){my $room=send_load_room($AUTO_CODE);my $ref=$room&&send_find_relay($room,$1);unlink $path if !$ref&&$now-$mt>600;}
elsif($f=~/\A\.(?:rate-|relay-tmp-)/){unlink $path if $now-$mt>3600;}}});}
sub send_body_json{my($body)=@_;my $d=json_decode($body);return (ref($d) eq "HASH")?$d:undef;}
sub api_send_auto_join{my($sock,$ip,$body)=@_;send_cleanup(0);my $d=send_body_json($body)||{};my $device=(defined $d->{device}&&!ref($d->{device})&&$d->{device}=~/\A[A-Za-z0-9_-]{8,64}\z/)?sha256_hex($d->{device}):"";
my $r=with_lock(sub{
return [429,"连接太频繁了，等几分钟再试"] if send_rate_over("autojoin",$ip,60);
my $now=time();my $room=send_load_room($AUTO_CODE);
if(!$room){$room={code=>$AUTO_CODE,created=>$now,expires=>$now+$ROOM_PAIRED_TTL,seq=>0,peers=>[],messages=>[],relays=>[]};}
send_prune_stale($room,-1);send_prune_relays($room);
if(@{$room->{peers}||[]}>=2){send_save_room($room);return [409,"已有两台设备连接，先关掉一台再刷新"];}
my %used=map{int($_->{slot}//0)=>1}@{$room->{peers}||[]};
my $slot=$used{0}?1:0;
my $token=rand_hex(16);
push @{$room->{peers}},{token_hash=>sha256_hex($token),joined=>$now,slot=>$slot,last_seen=>$now,device=>$device};
$room->{expires}=$now+$ROOM_PAIRED_TTL;send_save_room($room);send_rate_bump("autojoin",$ip);
return [200,$token,$slot,(@{$room->{peers}}>=2?1:0),int($room->{seq}||0)];});
if($r->[0]==200){send_json($sock,200,"{\"ok\":true,\"room\":".json_str($AUTO_CODE).",\"token\":".json_str($r->[1]).",\"me\":".int($r->[2]).",\"paired\":".($r->[3]?"true":"false").",\"seq\":".int($r->[4])."}");}
else{send_err($sock,$r->[0],$r->[1]);}}
sub api_send_leave{my($sock,$body)=@_;my $d=send_body_json($body);
if(!$d){send_err($sock,400,"请求格式不正确");return;}
my($code,$token)=($d->{room},$d->{token});
my $r=with_lock(sub{my $room=send_load_auto($code);
return [404,"房间不存在或已过期"] if !$room;
my $me=send_peer_index($room,$token);return [401,"配对凭证无效"] if $me<0;
$room->{peers}=[grep{int($_->{slot}//-1)!=$me}@{$room->{peers}||[]}];
if(@{$room->{peers}}){send_append_msg($room,$me,"{\"kind\":\"peer-left\"}");}
else{send_room_emptied($room);}
send_save_room($room);return [200];});
if($r->[0]==200){send_json($sock,200,"{\"ok\":true}");}
else{send_err($sock,$r->[0],$r->[1]);}}
sub api_send_signal{my($sock,$body)=@_;send_cleanup(0);my $d=send_body_json($body);
if(!$d){send_err($sock,400,"请求格式不正确");return;}
my($code,$token,$payload)=($d->{room},$d->{token},$d->{payload});
if(!defined $payload||ref($payload)||!length($payload)||length($payload)>$MAX_PAYLOAD){send_err($sock,400,"信令内容不正确或过长");return;}
my $r=with_lock(sub{my $room=send_load_auto($code);
return [404,"房间不存在或已过期"] if !$room;
my $me=send_peer_index($room,$token);return [401,"配对凭证无效"] if $me<0;
send_touch_peer($room,$me);
my $seq=send_append_msg($room,$me,$payload);send_save_room($room);return [200,$seq];});
if($r->[0]==200){send_json($sock,200,"{\"ok\":true,\"seq\":".int($r->[1])."}");}
else{send_err($sock,$r->[0],$r->[1]);}}
my($POLL_MYDEV,$POLL_ME);my %POLL_PRESENT;
sub relay_state_ok{my($relay)=@_;
return 0 if $POLL_MYDEV ne ""&&($relay->{from_dev}||"") ne ""?($relay->{from_dev} eq $POLL_MYDEV):(int($relay->{from}||0)==$POLL_ME);
# 没传完且发送方不在场：先不让接收方干等，发送方回来续传后才列出
return 0 if ($relay->{state}||"") eq "uploading"&&($relay->{from_dev}||"") ne ""&&!$POLL_PRESENT{$relay->{from_dev}};
return 1;}
sub api_send_poll{my($sock,$body)=@_;send_cleanup(0);my $d=send_body_json($body);
if(!$d){send_err($sock,400,"请求格式不正确");return;}
my($code,$token,$after)=($d->{room},$d->{token},int($d->{after}||0));
my $r=with_lock(sub{my $room=send_load_auto($code);
return [404,"房间不存在或已过期"] if !$room;
my $me=send_peer_index($room,$token);return [401,"配对凭证无效"] if $me<0;
my $dirty=send_touch_peer($room,$me);
$dirty=1 if send_prune_stale($room,$me);
send_save_room($room) if $dirty;
my @msgs=grep{$_->{from}!=$me&&int($_->{seq})>$after}@{$room->{messages}||[]};
my $joined=(@{$room->{peers}||[]}>=2)?"true":"false";
send_prune_relays($room);
my $mydev=send_peer_device($room,$me);
%POLL_PRESENT=map{($_->{device}||"")=>1}grep{($_->{device}||"") ne ""}@{$room->{peers}||[]};$POLL_MYDEV=$mydev;$POLL_ME=$me;
my $relay_list=join(",",map{"{\"id\":".json_str($_->{id}).",\"name\":".json_str($_->{name}).",\"size\":".int($_->{size}||0).",\"from\":".int($_->{from}||0).",\"chunk_size\":".int($_->{chunk_size}||0).",\"chunks\":".int($_->{chunks}||0).",\"state\":".json_str($_->{state}||"ready").",\"offline\":".int($_->{offline}||0).",\"updated\":".int($_->{updated}||0)."}"}grep{int($_->{chunks}||0)>0&&relay_state_ok($_)}@{$room->{relays}||[]});
$room->{inbox_texts}=[grep{time()<=int($_->{expires}||0)}@{$room->{inbox_texts}||[]}];
my $text_list=join(",",map{"{\"id\":".json_str($_->{id}).",\"text\":".json_str($_->{text}||"").",\"created\":".int($_->{created}||0)."}"}grep{$mydev eq ""||($_->{from_dev}||"") ne $mydev}@{$room->{inbox_texts}});
my $list=join(",",map{"{\"seq\":".int($_->{seq}).",\"from\":".int($_->{from}).",\"payload\":".json_str($_->{payload})."}"}@msgs);
return [200,"{\"ok\":true,\"peer_joined\":$joined,\"seq\":".int($room->{seq}||0).",\"messages\":[$list],\"relays\":[$relay_list],\"inbox_texts\":[$text_list]}"];});
if($r->[0]==200){send_json($sock,200,$r->[1]);}else{send_err($sock,$r->[0],$r->[1]);}}
sub relay_usage_bytes{ensure_dirs();opendir my $dh,$SEND_DIR or return 0;my @files=readdir($dh);closedir $dh;my $total=0;
for my $f(@files){next unless $f=~/\A(?:relay-[0-9a-f]{24}\.bin|\.relay-tmp-[0-9a-f]{24})\z/;my @st=stat("$SEND_DIR/$f");$total+=$st[7] if @st;}return $total;}
sub drive_usage_bytes{ensure_dirs();opendir my $dh,$DRIVE_DIR or return 0;my @files=readdir($dh);closedir $dh;my $total=0;
for my $f(@files){next unless $f=~/\Afile-[0-9a-f]{24}\.bin\z/;my @st=stat("$DRIVE_DIR/$f");$total+=$st[7] if @st;}return $total;}
sub total_usage_bytes{return relay_usage_bytes()+drive_usage_bytes();}
sub relay_tmp_unallocated{my($except)=@_;ensure_dirs();my $total=0;
for my $dir($SEND_DIR,$DRIVE_DIR){opendir my $dh,$dir or next;my @files=readdir($dh);closedir $dh;
for my $f(@files){next unless $f=~/\A(?:\.relay-tmp-[0-9a-f]{24}|relay-[0-9a-f]{24}\.bin|file-[0-9a-f]{24}\.bin)\z/;next if defined $except&&$f eq $except;my @st=stat("$dir/$f");next unless @st;my $alloc=($st[12]||0)*512;my $unalloc=$st[7]-$alloc;$total+=$unalloc if $unalloc>0;}}return $total;}
sub free_bytes{my $out="";if(open my $fh,"-|","df","-kP","--",$SEND_DIR){local $/;$out=<$fh>;close $fh;}
return undef unless defined $out;my @lines=grep{length}split(/\n/,$out);return undef if @lines<2;my @cols=split(/\s+/,$lines[-1]);return undef unless @cols>=4&&$cols[3]=~/\A\d+\z/;return $cols[3]*1024;}
sub sanitize_filename{my($name)=@_;$name="" unless defined $name;$name=~s/.*[\/\\]//s;$name=~s/[\x00-\x1f\x7f]//g;$name=trim($name);$name=~s/\A\.+//;$name=trim($name);
my @chars=$name=~/[\x00-\x7f]|[\xc0-\xdf][\x80-\xbf]|[\xe0-\xef][\x80-\xbf]{2}|[\xf0-\xf4][\x80-\xbf]{3}|./gs;
if(@chars>120){@chars=@chars[0..119];$name=join("",@chars);$name=trim($name);}
return length($name)?$name:"file";}
sub api_send_relay_check{my($sock,$body)=@_;send_cleanup(0);my $d=send_body_json($body);
if(!$d){send_err($sock,400,"请求格式不正确");return;}
my($code,$token,$size)=($d->{room},$d->{token},$d->{size});my $offline=$d->{offline}?1:0;
if(!defined $size||ref($size)||$size!~/\A\d+\z/){send_err($sock,400,"检查请求不正确");return;}
if($size<=0){send_err($sock,400,"请选择要发送的文件");return;}
if($size>$MAX_SEND_FILE){send_err($sock,413,"文件超过 10GB，传不了这么大的文件");return;}
my $r=with_lock(sub{my $room=send_load_auto($code);
return [404,"房间不存在或已过期"] if !$room;
my $me=send_peer_index($room,$token);return [401,"配对凭证无效"] if $me<0;
send_touch_peer($room,$me);send_prune_stale($room,$me);
return [409,"对方还没打开这个页面"] if !$offline&&@{$room->{peers}||[]}<2;
send_prune_relays($room);
return [409,"待下载的文件太多了，等对方下载几个再发"] if @{$room->{relays}}>=$MAX_PENDING_RELAY;
return [507,"服务器空间已满（中转+网盘总配额 10GB），等对方下载完或删点网盘文件再发"] if total_usage_bytes()+$size>$RELAY_QUOTA;
my $free=free_bytes();
return [507,"服务器剩余空间不够放这个文件（要预留 2GB 空闲），请改走直连或 LocalSend，或稍后再试"] if defined $free&&$free-relay_tmp_unallocated(undef)-$size<$RELAY_MIN_FREE;
return [200];});
if($r->[0]==200){send_json($sock,200,"{\"ok\":true}");}
else{send_err($sock,$r->[0],$r->[1]);}}
sub api_send_relay_upload{my($sock,$query,$body,$cl)=@_;send_cleanup(0);
if($cl<=0){send_err($sock,400,"请选择要发送的文件");return;}
if($cl>$MAX_SEND_FILE){send_err($sock,413,"文件超过 10GB，传不了这么大的文件");return;}
my $q=parse_form($query);my($code,$token)=($q->{room}||"",$q->{token}||"");
my $name=sanitize_filename($q->{name});
my $auth=with_lock(sub{my $room=send_load_auto($code);
return [404,"房间不存在或已过期"] if !$room;
my $me=send_peer_index($room,$token);return [401,"配对凭证无效"] if $me<0;
send_touch_peer($room,$me);send_prune_stale($room,$me);
return [409,"对方还没打开这个页面"] if @{$room->{peers}||[]}<2;
my $need=time()+$RELAY_TTL+7200;$room->{expires}=$need if int($room->{expires}||0)<$need;send_save_room($room);
return [200,$me];});
if($auth->[0]!=200){send_err($sock,$auth->[0],$auth->[1]);return;}
my $me=$auth->[1];ensure_dirs();my $id=rand_hex(12);my $tmp="$SEND_DIR/.relay-tmp-$id";
# 配额/空闲检查与预留必须在同一把锁里，避免并发上传一起冲过上限。
# 预留文件先 truncate 到声明大小（稀疏文件），后续配额统计按文件大小计入，写满前不会被别的上传挤占。
my $reserve=with_lock(sub{
if(total_usage_bytes()+$cl>$RELAY_QUOTA){return [507,"服务器中转空间已满（总配额 10GB），等对方下载完或稍后再发"];}
my $free=free_bytes();
if(defined $free&&$free-relay_tmp_unallocated(undef)-$cl<$RELAY_MIN_FREE){return [507,"服务器剩余空间不够放这个文件（要预留 2GB 空闲），请改走直连或 LocalSend，或稍后再试"];}
open my $rf,">",$tmp or return [500,"服务器保存失败，请重试"];binmode $rf;chmod(0600,$tmp);
if(!truncate($rf,$cl)){close $rf;unlink $tmp;return [507,"服务器剩余空间不够放这个文件，请改走直连或 LocalSend"];}
close $rf;return [200];});
if($reserve->[0]!=200){send_err($sock,$reserve->[0],$reserve->[1]);return;}
open my $fh,"+<",$tmp or do{unlink $tmp;send_err($sock,500,"服务器保存失败，请重试");return;};binmode $fh;seek($fh,0,0);
my $total=0;my $ok=1;
my $write_chunk=sub{my($chunk)=@_;$total+=length($chunk);if($total>$MAX_SEND_FILE){$ok=0;return;}my $off=0;while($off<length($chunk)){my $n=syswrite($fh,$chunk,length($chunk)-$off,$off);if(!defined $n||$n==0){$ok=0;last;}$off+=$n;}};
$write_chunk->(substr($body,0,$cl)) if length($body);
while($ok&&$total<$cl){my $chunk="";my $want=$cl-$total;$want=262144 if $want>262144;my $n=sysread($sock,$chunk,$want);last if !defined $n||$n==0;$write_chunk->($chunk);}
close $fh;
if(!$ok||$total!=$cl){unlink $tmp;send_err($sock,400,"上传中断或服务器空间不足，请重试");return;}
my $final=send_relay_path($id);chmod(0600,$tmp);
if(!rename($tmp,$final)){unlink $tmp;send_err($sock,500,"服务器保存失败，请重试");return;}
my $r=with_lock(sub{my $room=send_load_auto($code);
if(!$room||send_peer_index($room,$token)!=$me){unlink $final;return [410,"连接已断开，请刷新页面重试"];}
send_prune_relays($room);if(@{$room->{relays}}>=$MAX_PENDING_RELAY){unlink $final;return [409,"待下载的中转文件太多了，等对方下载几个再发"];}
my $now=time();push @{$room->{relays}},{id=>$id,name=>$name,size=>$total,from=>$me,created=>$now,expires=>$now+$RELAY_TTL,ticket_hash=>""};
my $payload="{\"kind\":\"relay-ready\",\"id\":".json_str($id).",\"name\":".json_str($name).",\"size\":$total}";
send_append_msg($room,$me,$payload);send_save_room($room);return [201];});
if($r->[0]==201){send_json($sock,201,"{\"ok\":true,\"id\":".json_str($id).",\"size\":$total}");}
else{send_err($sock,$r->[0],$r->[1]);}}

# ---------- 分块中转（边传边下） ----------
# 发送方 relay-start 预留整文件大小的稀疏文件，分块按偏移写入；位图 have 标记已到的块。
# 接收方收到 relay-start 信令后按序取块，块到了就下，不等整文件上传完。
sub relay_expected_chunk{my($relay,$idx)=@_;my $rest=int($relay->{size})-$idx*int($relay->{chunk_size});return $rest<int($relay->{chunk_size})?$rest:int($relay->{chunk_size});}
sub api_send_relay_start{my($sock,$body)=@_;send_cleanup(0);my $d=send_body_json($body);
if(!$d){send_err($sock,400,"请求格式不正确");return;}
my($code,$token,$size)=($d->{room},$d->{token},$d->{size});my $offline=$d->{offline}?1:0;
my $name=sanitize_filename($d->{name});
my $last_modified=(defined $d->{last_modified}&&!ref($d->{last_modified})&&$d->{last_modified}=~/\A\d+\z/)?int($d->{last_modified}):0;
my $resume_id=(defined $d->{resume_id}&&!ref($d->{resume_id})&&$d->{resume_id}=~/\A[0-9a-f]{24}\z/)?$d->{resume_id}:"";
if(!defined $size||ref($size)||$size!~/\A\d+\z/){send_err($sock,400,"发送请求不正确");return;}
if($size<=0){send_err($sock,400,"请选择要发送的文件");return;}
if($size>$MAX_SEND_FILE){send_err($sock,413,"文件超过 10GB，传不了这么大的文件");return;}
my $id=$resume_id||rand_hex(12);my $path=send_relay_path($id);
my $chunks=int(($size+$RELAY_CHUNK-1)/$RELAY_CHUNK);
my $r=with_lock(sub{my $room=send_load_auto($code);
return [404,"房间不存在或已过期"] if !$room;
my $me=send_peer_index($room,$token);return [401,"配对凭证无效"] if $me<0;
send_touch_peer($room,$me);send_prune_stale($room,$me);
send_prune_relays($room);
my $now=time();
if($resume_id){
my $relay=send_find_relay($room,$resume_id);
return [404,"未传完的文件已过期或被删除，请重新发送"] if !$relay;
return [403,"只能续传自己发的文件"] if !relay_is_own($room,$me,$relay);
return [409,"这个文件和未传完的对不上（名字或大小不同），请选原来的文件"] if int($relay->{size})!=$size||($relay->{name}||"") ne $name;
return [410,"对方已取消接收这个文件"] if ($relay->{state}||"") eq "failed";
# 续传不重复计配额（空间已预留）；只更新状态并通知对方
$relay->{from}=$me;$relay->{offline}=$offline;$relay->{updated}=$now;
$relay->{expires}=$now+$OFFLINE_TTL;
$relay->{last_modified}=$last_modified if $last_modified;
my $have=$relay->{have}||("0"x int($relay->{chunks}||0));
$relay->{state}=($have!~/0/)?"ready":"uploading";
if(@{$room->{peers}||[]}>=2){my $payload="{\"kind\":\"relay-start\",\"id\":".json_str($id).",\"name\":".json_str($name).",\"size\":$size,\"chunk_size\":$RELAY_CHUNK,\"chunks\":$chunks,\"offline\":$offline}";send_append_msg($room,$me,$payload);}
my $need=$now+$OFFLINE_TTL+7200;$room->{expires}=$need if int($room->{expires}||0)<$need;
send_save_room($room);return [201,$have];}
return [409,"对方还没打开这个页面"] if !$offline&&@{$room->{peers}||[]}<2;
return [409,"待下载的文件太多了，等对方下载几个再发"] if @{$room->{relays}}>=$MAX_PENDING_RELAY;
return [507,"服务器空间已满（中转+网盘总配额 10GB），等对方下载完或删点网盘文件再发"] if total_usage_bytes()+$size>$RELAY_QUOTA;
my $free=free_bytes();
return [507,"服务器剩余空间不够放这个文件（要预留 2GB 空闲），请改走直连或 LocalSend，或稍后再试"] if defined $free&&$free-relay_tmp_unallocated(undef)-$size<$RELAY_MIN_FREE;
ensure_dirs();
open my $rf,">",$path or return [500,"服务器保存失败，请重试"];binmode $rf;chmod(0600,$path);
if(!truncate($rf,$size)){close $rf;unlink $path;return [507,"服务器剩余空间不够放这个文件，请改走直连或 LocalSend"];}
close $rf;
push @{$room->{relays}},{id=>$id,name=>$name,size=>$size,from=>$me,created=>$now,updated=>$now,last_modified=>$last_modified,expires=>$now+$OFFLINE_TTL,ticket_hash=>"",chunk_size=>$RELAY_CHUNK,chunks=>$chunks,state=>"uploading",have=>("0"x$chunks),offline=>$offline,from_dev=>send_peer_device($room,$me)};
my $payload="{\"kind\":\"relay-start\",\"id\":".json_str($id).",\"name\":".json_str($name).",\"size\":$size,\"chunk_size\":$RELAY_CHUNK,\"chunks\":$chunks,\"offline\":$offline}";
send_append_msg($room,$me,$payload);
my $need=$now+$OFFLINE_TTL+7200;$room->{expires}=$need if int($room->{expires}||0)<$need;
send_save_room($room);return [201,"0"x$chunks];});
if($r->[0]==201){send_json($sock,201,"{\"ok\":true,\"id\":".json_str($id).",\"chunk_size\":$RELAY_CHUNK,\"chunks\":$chunks,\"have\":".json_str($r->[1])."}");}
else{send_err($sock,$r->[0],$r->[1]);}}
sub api_send_relay_chunk{my($sock,$query,$body,$cl)=@_;
my $q=parse_form($query);my($code,$token,$id,$idx)=($q->{room}||"",$q->{token}||"",$q->{id}||"",$q->{index});
if($id!~/\A[0-9a-f]{24}\z/||!defined $idx||$idx!~/\A\d+\z/){send_err($sock,400,"分块请求不正确");return;}
$idx=int($idx);
my $auth=with_lock(sub{my $room=send_load_auto($code);
return [404,"房间不存在或已过期"] if !$room;
my $me=send_peer_index($room,$token);return [401,"配对凭证无效"] if $me<0;
my $relay=send_find_relay($room,$id);
return [404,"中转文件不存在或已被删除"] if !$relay;
return [403,"只能上传自己发的文件"] if !relay_is_own($room,$me,$relay);$relay->{from}=$me;
return [410,"对方已取消接收这个文件"] if ($relay->{state}||"") eq "failed";
return [400,"分块编号不正确"] if $idx>=int($relay->{chunks}||0);
return [400,"分块大小不正确"] if $cl!=relay_expected_chunk($relay,$idx);
send_touch_peer($room,$me);send_save_room($room);
return [200,int($relay->{chunk_size})];});
if($auth->[0]!=200){send_err($sock,$auth->[0],$auth->[1]);return;}
my $path=send_relay_path($id);
open my $fh,"+<",$path or do{send_err($sock,404,"中转文件不存在或已被删除");return;};binmode $fh;
seek($fh,$idx*$auth->[1],0) or do{close $fh;send_err($sock,500,"服务器保存失败，请重试");return;};
my $off=0;my $ok=1;
while($off<length($body)){my $n=syswrite($fh,$body,length($body)-$off,$off);if(!defined $n||$n==0){$ok=0;last;}$off+=$n;}
close $fh;
if(!$ok||$off!=$cl){send_err($sock,500,"服务器保存失败，请重试");return;}
# 写完再在锁里标记位图；重复上传同一块是幂等的（覆盖同偏移、位图已是 1）
my $r=with_lock(sub{my $room=send_load_auto($code);
return [404,"房间不存在或已过期"] if !$room;
my $relay=send_find_relay($room,$id);
return [404,"中转文件不存在或已被删除"] if !$relay;
return [410,"对方已取消接收这个文件"] if ($relay->{state}||"") eq "failed";
my $have=$relay->{have}||("0"x int($relay->{chunks}||0));
substr($have,$idx,1)="1";$relay->{have}=$have;
my $done=($have!~/0/)?1:0;
$relay->{state}=$done?"ready":"uploading";
$relay->{updated}=time();$relay->{expires}=time()+$OFFLINE_TTL;   # 有活动就续 24 小时断点窗口
send_save_room($room);return [200,$done];});
if($r->[0]==200){send_json($sock,200,"{\"ok\":true,\"complete\":".($r->[1]?"true":"false")."}");}
else{send_err($sock,$r->[0],$r->[1]);}}
sub relay_is_own{my($r,$me,$relay)=@_;my $dev=send_peer_device($r,$me);return ($dev ne ""&&($relay->{from_dev}||"") ne "")?($relay->{from_dev} eq $dev):(int($relay->{from})==$me);}
sub relay_auth_entry{my($code,$token,$id)=@_;my $room=send_load_auto($code);
return [404,"房间不存在或已过期"] if !$room;
my $me=send_peer_index($room,$token);return [401,"配对凭证无效"] if $me<0;
my $relay=send_find_relay($room,$id);
return [404,"中转文件不存在或已被删除"] if !$relay;
return [200,$room,$me,$relay];}
sub api_send_relay_status{my($sock,$body)=@_;my $d=send_body_json($body);
if(!$d){send_err($sock,400,"请求格式不正确");return;}
my($code,$token,$id)=($d->{room},$d->{token},$d->{id});
if(!defined $id||ref($id)||$id!~/\A[0-9a-f]{24}\z/){send_err($sock,400,"请求不正确");return;}
my $r=with_lock(sub{my $a=relay_auth_entry($code,$token,$id);return $a if $a->[0]!=200;
my(undef,$room,$me,$relay)=@$a;send_save_room($room) if send_touch_peer($room,$me);
my $have=$relay->{have}||"";my $count=()=$have=~/1/g;
return [200,"{\"ok\":true,\"state\":".json_str($relay->{state}||"ready").",\"size\":".int($relay->{size}).",\"chunk_size\":".int($relay->{chunk_size}||0).",\"chunks\":".int($relay->{chunks}||0).",\"have_count\":$count,\"have\":".json_str($have)."}"];});
if($r->[0]==200){send_json($sock,200,$r->[1]);}else{send_err($sock,$r->[0],$r->[1]);}}
sub api_send_relay_fetch{my($sock,$body)=@_;my $d=send_body_json($body);
if(!$d){send_err($sock,400,"请求格式不正确");return;}
my($code,$token,$id,$idx)=($d->{room},$d->{token},$d->{id},$d->{index});
if(!defined $id||ref($id)||$id!~/\A[0-9a-f]{24}\z/||!defined $idx||ref($idx)||$idx!~/\A\d+\z/){send_err($sock,400,"下载请求不正确");return;}
$idx=int($idx);
my $r=with_lock(sub{my $a=relay_auth_entry($code,$token,$id);return $a if $a->[0]!=200;
my(undef,$room,$me,$relay)=@$a;
return [403,"不能下载自己发的文件"] if relay_is_own($room,$me,$relay);
return [410,"对方已取消发送这个文件"] if ($relay->{state}||"") eq "failed";
return [400,"分块编号不正确"] if $idx>=int($relay->{chunks}||0);
return [409,"这块还没传到服务器"] if substr($relay->{have}||"",$idx,1) ne "1";
my $dirty=send_touch_peer($room,$me);
if(int($relay->{expires}||0)<time()+1800){$relay->{expires}=time()+$OFFLINE_TTL;$dirty=1;}
send_save_room($room) if $dirty;
return [200,relay_expected_chunk($relay,$idx),int($relay->{chunk_size})];});
if($r->[0]!=200){send_err($sock,$r->[0],$r->[1]);return;}
my($want,$chunk_size)=($r->[1],$r->[2]);
my $path=send_relay_path($id);
open my $fh,"<",$path or do{send_err($sock,404,"中转文件不存在或已被删除");return;};binmode $fh;
seek($fh,$idx*$chunk_size,0);
my $data="";while(length($data)<$want){my $chunk="";my $n=sysread($fh,$chunk,$want-length($data));last if !defined $n||$n==0;$data.=$chunk;}
close $fh;
if(length($data)!=$want){send_err($sock,500,"服务器读取失败，请重试");return;}
send_resp($sock,200,"application/octet-stream",$data,["Cache-Control: no-store","X-Content-Type-Options: nosniff","Referrer-Policy: no-referrer"]);}
sub api_send_relay_done{my($sock,$body)=@_;my $d=send_body_json($body);
if(!$d){send_err($sock,400,"请求格式不正确");return;}
my($code,$token,$id)=($d->{room},$d->{token},$d->{id});
if(!defined $id||ref($id)||$id!~/\A[0-9a-f]{24}\z/){send_err($sock,400,"请求不正确");return;}
my $r=with_lock(sub{my $a=relay_auth_entry($code,$token,$id);
if($a->[0]!=200){return [200] if $a->[0]==404;return $a;}   # 已删就算成功，重复确认幂等
my(undef,$room,$me,$relay)=@$a;
return [403,"只能由接收方确认下载完成"] if relay_is_own($room,$me,$relay);
my $p=send_relay_path($id);unlink $p if $p;
$room->{relays}=[grep{($_->{id}||"") ne $id}@{$room->{relays}||[]}];
send_save_room($room);return [200];});
if($r->[0]==200){send_json($sock,200,"{\"ok\":true}");}
else{send_err($sock,$r->[0],$r->[1]);}}
sub api_send_relay_abort{my($sock,$body)=@_;my $d=send_body_json($body);
if(!$d){send_err($sock,400,"请求格式不正确");return;}
my($code,$token,$id)=($d->{room},$d->{token},$d->{id});
if(!defined $id||ref($id)||$id!~/\A[0-9a-f]{24}\z/){send_err($sock,400,"请求不正确");return;}
my $reason=sanitize_filename($d->{reason}||"已取消");$reason="已取消" if $reason eq "file";
my $cancel=$d->{cancel}?1:0;
my $r=with_lock(sub{my $a=relay_auth_entry($code,$token,$id);
if($a->[0]!=200){return [200] if $a->[0]==404;return $a;}
my(undef,$room,$me,$relay)=@$a;
my $own=relay_is_own($room,$me,$relay);
if($own&&!$cancel){
# 发送方只是中断/暂停：保留已传部分 24 小时，回来可断点续传，不删
$relay->{updated}=time();$relay->{expires}=time()+$OFFLINE_TTL;send_save_room($room);return [200];}
if(($relay->{state}||"") ne "failed"){
$relay->{state}="failed";$relay->{expires}=time()+600;
my $p=send_relay_path($id);unlink $p if $p;
my $payload="{\"kind\":\"relay-failed\",\"id\":".json_str($id).",\"reason\":".json_str($reason)."}";
send_append_msg($room,$me,$payload);send_save_room($room);}
return [200];});
if($r->[0]==200){send_json($sock,200,"{\"ok\":true}");}
else{send_err($sock,$r->[0],$r->[1]);}}
sub api_send_relay_ticket{my($sock,$body)=@_;send_cleanup(0);my $d=send_body_json($body);
if(!$d){send_err($sock,400,"请求格式不正确");return;}
my($code,$token,$id)=($d->{room},$d->{token},$d->{id});
if(!defined $id||ref($id)||$id!~/\A[0-9a-f]{24}\z/){send_err($sock,400,"下载请求不正确");return;}
my $r=with_lock(sub{my $room=send_load_auto($code);
return [404,"房间不存在或已过期"] if !$room;
my $me=send_peer_index($room,$token);return [401,"配对凭证无效"] if $me<0;
send_touch_peer($room,$me);
my $relay=send_find_relay($room,$id);
return [404,"中转文件不存在或已被下载删除"] if !$relay;
return [403,"不能下载自己发的文件"] if relay_is_own($room,$me,$relay);
if(time()>int($relay->{expires}||0)){send_prune_relays($room);send_save_room($room);return [410,"中转文件已过期，请对方重发"];}
my $ticket=rand_hex(16);$relay->{ticket_hash}=sha256_hex($ticket);my $need=time()+$RELAY_TTL+3600;$room->{expires}=$need if int($room->{expires}||0)<$need;send_save_room($room);
return [200,"/api/send/relay-download?room=$code&id=$id&ticket=$ticket"];});
if($r->[0]==200){send_json($sock,200,"{\"ok\":true,\"download_url\":".json_str($r->[1])."}");}
else{send_err($sock,$r->[0],$r->[1]);}}
sub api_send_relay_download{my($sock,$query)=@_;send_cleanup(0);my $q=parse_form($query);
my($code,$id,$ticket)=($q->{room}||"",$q->{id}||"",$q->{ticket}||"");
if($code ne $AUTO_CODE||$id!~/\A[0-9a-f]{24}\z/||$ticket!~/\A[0-9a-f]{32}\z/){send_err($sock,400,"下载链接不正确");return;}
my $r=with_lock(sub{my $room=send_load_auto($code);
return [404,"房间不存在或已过期"] if !$room;
my $relay=send_find_relay($room,$id);
return [404,"中转文件不存在或已被下载删除"] if !$relay;
if(time()>int($relay->{expires}||0)){send_prune_relays($room);send_save_room($room);return [410,"中转文件已过期，请对方重发"];}
return [401,"下载链接无效或已使用"] if !safe_eq(sha256_hex($ticket),$relay->{ticket_hash}||"");
$relay->{ticket_hash}="";send_save_room($room);
return [200,$relay->{name},int($relay->{size}||0)];});
if($r->[0]!=200){send_err($sock,$r->[0],$r->[1]);return;}
my($name,$size)=($r->[1],$r->[2]);my $path=send_relay_path($id);
open my $fh,"<",$path or do{send_err($sock,404,"中转文件不存在或已被下载删除");return;};binmode $fh;
my $fallback=$name;$fallback=~s/[^\x20-\x7e]/_/g;$fallback=~s/"/_/g;$fallback="file" unless length($fallback);
my $head="HTTP/1.1 200 OK\r\nContent-Type: application/octet-stream\r\nContent-Length: $size\r\nConnection: close\r\nCache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\nReferrer-Policy: no-referrer\r\nContent-Disposition: attachment; filename=\"$fallback\"; filename*=UTF-8''".pct_encode($name)."\r\n\r\n";
sock_write_all($sock,$head);
my $sent=0;my $ok=1;
while(1){my $chunk="";my $n=sysread($fh,$chunk,1048576);last if !defined $n||$n==0;if(!sock_write_all($sock,$chunk)){$ok=0;last;}$sent+=$n;}
close $fh;
if($ok&&$sent==$size){with_lock(sub{my $room=send_load_auto($code);if($room){my @keep=grep{($_->{id}||"") ne $id}@{$room->{relays}||[]};if(@keep!=@{$room->{relays}||[]}){unlink $path;$room->{relays}=\@keep;send_save_room($room);}}});}}

# ---------- 离线文字 ----------
sub api_send_inbox_text{my($sock,$body)=@_;send_cleanup(0);my $d=send_body_json($body);
if(!$d){send_err($sock,400,"请求格式不正确");return;}
my($code,$token,$text)=($d->{room},$d->{token},$d->{text});
if(!defined $text||ref($text)||!length(trim($text))||length($text)>24000){send_err($sock,400,"文字内容不正确或过长");return;}
my $r=with_lock(sub{my $room=send_load_auto($code);
return [404,"房间不存在或已过期"] if !$room;
my $me=send_peer_index($room,$token);return [401,"配对凭证无效"] if $me<0;
send_touch_peer($room,$me);
$room->{inbox_texts}=[grep{time()<=int($_->{expires}||0)}@{$room->{inbox_texts}||[]}];
return [409,"离线文字太多了，等对方打开页面收掉再发"] if @{$room->{inbox_texts}}>=50;
my $now=time();push @{$room->{inbox_texts}},{id=>rand_hex(8),from_dev=>send_peer_device($room,$me),text=>$text,created=>$now,expires=>$now+$OFFLINE_TTL};
send_save_room($room);return [201];});
if($r->[0]==201){send_json($sock,201,"{\"ok\":true}");}
else{send_err($sock,$r->[0],$r->[1]);}}
sub api_send_inbox_text_ack{my($sock,$body)=@_;my $d=send_body_json($body);
if(!$d){send_err($sock,400,"请求格式不正确");return;}
my($code,$token,$id)=($d->{room},$d->{token},$d->{id});
my $r=with_lock(sub{my $room=send_load_auto($code);
return [404,"房间不存在或已过期"] if !$room;
my $me=send_peer_index($room,$token);return [401,"配对凭证无效"] if $me<0;
$room->{inbox_texts}=[grep{($_->{id}||"") ne ($id||"")}@{$room->{inbox_texts}||[]}];
send_save_room($room);return [200];});
if($r->[0]==200){send_json($sock,200,"{\"ok\":true}");}
else{send_err($sock,$r->[0],$r->[1]);}}

# ---------- 私人网盘 ----------
# 密码保护，文件存 data/drive（随机 id，不对外静态访问）；与中转共享总量配额和 2GB 空闲保护。
my $DRIVE_META="$DRIVE_DIR/meta.json";
my $FAST_SHA=eval{require Digest::SHA;1}?1:0;
sub pw_hash{my($salt,$pw,$iter)=@_;my $h="$salt:$pw";
if($FAST_SHA){$h=Digest::SHA::sha256_hex($h) for 1..$iter;}
else{$h=sha256_hex($h) for 1..$iter;}
return $h;}
sub pw_iter{return $FAST_SHA?60000:3000;}
sub drive_load{ensure_dirs();my $raw=slurp($DRIVE_META);my $m=(defined $raw&&length($raw))?json_decode($raw):undef;
$m={} unless ref($m) eq "HASH";$m->{sessions}=[] unless ref($m->{sessions}) eq "ARRAY";$m->{files}=[] unless ref($m->{files}) eq "ARRAY";$m->{folders}=[] unless ref($m->{folders}) eq "ARRAY";return $m;}
sub drive_save{my($m)=@_;
my $pw="null";if(ref($m->{password}) eq "HASH"){$pw="{\"salt\":".json_str($m->{password}{salt}).",\"hash\":".json_str($m->{password}{hash}).",\"iter\":".int($m->{password}{iter}||3000)."}";}
my $sess=join(",",map{"{\"hash\":".json_str($_->{hash}).",\"expires\":".int($_->{expires}||0)."}"}@{$m->{sessions}});
my $files=join(",",map{"{\"id\":".json_str($_->{id}).",\"name\":".json_str($_->{name}).",\"size\":".int($_->{size}||0).",\"created\":".int($_->{created}||0).",\"updated\":".int($_->{updated}||0).",\"folder\":".json_str($_->{folder}||"").",\"state\":".json_str($_->{state}||"ready").",\"have\":".json_str($_->{have}||"").",\"chunks\":".int($_->{chunks}||0).",\"share_hash\":".json_str($_->{share_hash}||"").",\"share_expires\":".int($_->{share_expires}||0)."}"}@{$m->{files}});
my $folders=join(",",map{"{\"id\":".json_str($_->{id}).",\"name\":".json_str($_->{name}).",\"parent\":".json_str($_->{parent}||"").",\"created\":".int($_->{created}||0)."}"}@{$m->{folders}||[]});
write_atomic($DRIVE_META,"{\"password\":$pw,\"sessions\":[$sess],\"files\":[$files],\"folders\":[$folders]}",0600);}
sub drive_path{my($id)=@_;return undef unless defined $id&&$id=~/\A[0-9a-f]{24}\z/;return "$DRIVE_DIR/file-$id.bin";}
sub drive_find{my($m,$id)=@_;for my $f(@{$m->{files}}){return $f if ($f->{id}||"") eq ($id||"");}return undef;}
sub drive_prune_locked{my $m=drive_load();my $now=time();my $dirty=0;
my @sess=grep{$now<=int($_->{expires}||0)}@{$m->{sessions}};$dirty=1 if @sess!=@{$m->{sessions}};$m->{sessions}=\@sess;
my @keep;for my $f(@{$m->{files}}){if(($f->{state}||"") eq "uploading"&&$now-int($f->{updated}||$f->{created}||0)>86400){my $p=drive_path($f->{id});unlink $p if $p;$dirty=1;}else{push @keep,$f;}}
$m->{files}=\@keep;drive_save($m) if $dirty;}
sub drive_token_from{my($headers,$query,$body_token)=@_;
my $auth=$headers->{authorization}||"";return $1 if $auth=~/\ABearer\s+([0-9a-f]{64})\z/;
my $cookie=$headers->{cookie}||"";return $1 if $cookie=~/drive_session=([0-9a-f]{64})/;
my $q=parse_form($query||"");return $q->{token} if defined $q->{token}&&$q->{token}=~/\A[0-9a-f]{64}\z/;
return $body_token if defined $body_token&&!ref($body_token)&&$body_token=~/\A[0-9a-f]{64}\z/;
return "";}
sub drive_authed{my($m,$token)=@_;return 0 unless $token;my $hash=sha256_hex($token);my $now=time();
for my $s(@{$m->{sessions}}){return 1 if $now<=int($s->{expires}||0)&&safe_eq($hash,$s->{hash}||"");}return 0;}
sub drive_new_session{my($m)=@_;my $token=rand_hex(32);my $now=time();
$m->{sessions}=[grep{$now<=int($_->{expires}||0)}@{$m->{sessions}}];
push @{$m->{sessions}},{hash=>sha256_hex($token),expires=>$now+30*86400};
shift @{$m->{sessions}} while @{$m->{sessions}}>20;return $token;}
sub drive_cookie{my($token)=@_;return "Set-Cookie: drive_session=$token; Path=/; Max-Age=2592000; HttpOnly; SameSite=Lax; Secure";}
sub drive_usage_json{my($m)=@_;my $used=drive_usage_bytes();
return "\"usage\":$used,\"quota\":$DRIVE_QUOTA,\"total_usage\":".total_usage_bytes().",\"total_quota\":$RELAY_QUOTA";}
sub api_drive_status{my($sock,$headers,$query)=@_;
my $token=drive_token_from($headers,$query,undef);
my $r=with_lock(sub{my $m=drive_load();my $has=(ref($m->{password}) eq "HASH")?1:0;
return [$has,drive_authed($m,$token)?1:0,drive_usage_json($m)];});
send_json($sock,200,"{\"ok\":true,\"has_password\":".($r->[0]?"true":"false").",\"authed\":".($r->[1]?"true":"false").",".$r->[2]."}");}
sub api_drive_setup{my($sock,$ip,$body)=@_;my $d=send_body_json($body);
if(!$d){send_err($sock,400,"请求格式不正确");return;}
my $pw=$d->{password};
if(!defined $pw||ref($pw)||length($pw)<6||length($pw)>128){send_err($sock,400,"密码至少 6 位");return;}
if(send_rate_over("drivesetup",$ip,10)){send_err($sock,429,"尝试太频繁了，等几分钟再试");return;}
my $salt=rand_hex(16);my $iter=pw_iter();my $hash=pw_hash($salt,$pw,$iter);
my $r=with_lock(sub{my $m=drive_load();
return [409,"网盘密码已经设置过了，直接登录"] if ref($m->{password}) eq "HASH";
$m->{password}={salt=>$salt,hash=>$hash,iter=>$iter};
my $token=drive_new_session($m);drive_save($m);return [201,$token];});
if($r->[0]==201){send_resp($sock,201,"application/json; charset=utf-8","{\"ok\":true,\"token\":".json_str($r->[1])."}",["Cache-Control: no-store",drive_cookie($r->[1])]);}
else{send_rate_bump("drivesetup",$ip);send_err($sock,$r->[0],$r->[1]);}}
sub api_drive_login{my($sock,$ip,$body)=@_;my $d=send_body_json($body);
if(!$d){send_err($sock,400,"请求格式不正确");return;}
my $pw=$d->{password};
if(!defined $pw||ref($pw)||!length($pw)||length($pw)>128){send_err($sock,400,"请输入密码");return;}
if(send_rate_over("drivelogin",$ip,10)){send_err($sock,429,"密码试太多次了，等 10 分钟再试");return;}
my $meta=with_lock(sub{my $m=drive_load();return ref($m->{password}) eq "HASH"?$m->{password}:undef;});
if(!$meta){send_err($sock,409,"网盘还没设置密码，先设置一个");return;}
my $hash=pw_hash($meta->{salt},$pw,int($meta->{iter}||3000));
if(!safe_eq($hash,$meta->{hash})){send_rate_bump("drivelogin",$ip);send_err($sock,401,"密码不对");return;}
my $token=with_lock(sub{my $m=drive_load();my $t=drive_new_session($m);drive_save($m);return $t;});
send_resp($sock,200,"application/json; charset=utf-8","{\"ok\":true,\"token\":".json_str($token)."}",["Cache-Control: no-store",drive_cookie($token)]);}
sub api_drive_logout{my($sock,$headers,$body)=@_;my $d=send_body_json($body)||{};
my $token=drive_token_from($headers,"",$d->{token});
with_lock(sub{my $m=drive_load();my $hash=sha256_hex($token);
$m->{sessions}=[grep{($_->{hash}||"") ne $hash}@{$m->{sessions}}];drive_save($m);});
send_resp($sock,200,"application/json; charset=utf-8","{\"ok\":true}",["Cache-Control: no-store","Set-Cookie: drive_session=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax; Secure"]);}
sub api_drive_change_password{my($sock,$headers,$body)=@_;my $d=send_body_json($body);
if(!$d){send_err($sock,400,"请求格式不正确");return;}
my $token=drive_token_from($headers,"",$d->{token});
my($old,$new)=($d->{old_password},$d->{new_password});
if(!defined $new||ref($new)||length($new)<6||length($new)>128){send_err($sock,400,"新密码至少 6 位");return;}
my $meta=with_lock(sub{my $m=drive_load();return drive_authed($m,$token)&&ref($m->{password}) eq "HASH"?$m->{password}:undef;});
if(!$meta){send_err($sock,401,"先登录网盘再改密码");return;}
if(!defined $old||ref($old)||!safe_eq(pw_hash($meta->{salt},$old,int($meta->{iter}||3000)),$meta->{hash})){send_err($sock,401,"旧密码不对");return;}
my $salt=rand_hex(16);my $iter=pw_iter();my $hash=pw_hash($salt,$new,$iter);
with_lock(sub{my $m=drive_load();$m->{password}={salt=>$salt,hash=>$hash,iter=>$iter};
my $th=sha256_hex($token);$m->{sessions}=[grep{($_->{hash}||"") eq $th}@{$m->{sessions}}];drive_save($m);});
send_json($sock,200,"{\"ok\":true}");}
sub drive_require_auth{my($sock,$headers,$query,$body_token)=@_;
my $token=drive_token_from($headers,$query,$body_token);
my $ok=with_lock(sub{return drive_authed(drive_load(),$token)?1:0;});
if(!$ok){send_err($sock,401,"先登录网盘");return 0;}return 1;}
sub drive_folder_json{my($m)=@_;return join(",",map{"{\"id\":".json_str($_->{id}).",\"name\":".json_str($_->{name}).",\"parent\":".json_str($_->{parent}||"").",\"created\":".int($_->{created}||0)."}"}@{$m->{folders}||[]});}
sub drive_find_folder{my($m,$id)=@_;return undef if !defined $id||$id eq "";for my $f(@{$m->{folders}||[]}){return $f if ($f->{id}||"") eq $id;}return undef;}
sub api_drive_list{my($sock,$headers)=@_;
return unless drive_require_auth($sock,$headers,"",undef);
my $r=with_lock(sub{my $m=drive_load();my $now=time();
my $files=join(",",map{"{\"id\":".json_str($_->{id}).",\"name\":".json_str($_->{name}).",\"size\":".int($_->{size}||0).",\"created\":".int($_->{created}||0).",\"folder\":".json_str($_->{folder}||"").",\"state\":".json_str($_->{state}||"ready").",\"has_share\":".(($_->{share_hash}||"") ne ""&&(!int($_->{share_expires}||0)||$now<=int($_->{share_expires}))?"true":"false").",\"share_expires\":".int($_->{share_expires}||0)."}"}grep{($_->{state}||"ready") eq "ready"}@{$m->{files}});
return "{\"ok\":true,\"files\":[$files],\"folders\":[".drive_folder_json($m)."],".drive_usage_json($m)."}";});
send_json($sock,200,$r);}
sub api_drive_folder_create{my($sock,$headers,$body)=@_;my $d=send_body_json($body);
if(!$d){send_err($sock,400,"请求格式不正确");return;}
return unless drive_require_auth($sock,$headers,"",$d->{token});
my $name=sanitize_filename($d->{name});my $parent=(defined $d->{parent}&&!ref($d->{parent}))?$d->{parent}:"";
my $id=rand_hex(12);
my $r=with_lock(sub{my $m=drive_load();
return [404,"上级文件夹不存在"] if $parent ne ""&&!drive_find_folder($m,$parent);
return [409,"这个文件夹里已经有同名的了"] if grep{($_->{parent}||"") eq $parent&&($_->{name}||"") eq $name}@{$m->{folders}||[]};
push @{$m->{folders}},{id=>$id,name=>$name,parent=>$parent,created=>time()};drive_save($m);return [201,$id];});
if($r->[0]==201){send_json($sock,201,"{\"ok\":true,\"id\":".json_str($r->[1])."}");}
else{send_err($sock,$r->[0],$r->[1]);}}
sub api_drive_folder_rename{my($sock,$headers,$body)=@_;my $d=send_body_json($body);
if(!$d){send_err($sock,400,"请求格式不正确");return;}
return unless drive_require_auth($sock,$headers,"",$d->{token});
my $name=sanitize_filename($d->{name});
my $r=with_lock(sub{my $m=drive_load();my $f=drive_find_folder($m,$d->{id}||"");
return [404,"文件夹不存在"] if !$f;$f->{name}=$name;drive_save($m);return [200];});
if($r->[0]==200){send_json($sock,200,"{\"ok\":true}");}else{send_err($sock,$r->[0],$r->[1]);}}
sub api_drive_folder_delete{my($sock,$headers,$body)=@_;my $d=send_body_json($body);
if(!$d){send_err($sock,400,"请求格式不正确");return;}
return unless drive_require_auth($sock,$headers,"",$d->{token});
my $id=$d->{id}||"";
my $r=with_lock(sub{my $m=drive_load();
return [404,"文件夹不存在"] if !drive_find_folder($m,$id);
# 递归收集子文件夹，连同里面的文件一起删（前端已二次确认）
my %del=($id=>1);my $grew=1;
while($grew){$grew=0;for my $f(@{$m->{folders}||[]}){if($del{$f->{parent}||""}&&!$del{$f->{id}}){$del{$f->{id}}=1;$grew=1;}}}
for my $f(@{$m->{files}}){if($del{$f->{folder}||""}){my $p=drive_path($f->{id});unlink $p if $p;unlink "$DRIVE_DIR/thumb-$f->{id}.jpg";}}
$m->{files}=[grep{!$del{$_->{folder}||""}}@{$m->{files}}];
$m->{folders}=[grep{!$del{$_->{id}}}@{$m->{folders}||[]}];
drive_save($m);return [200,drive_usage_json($m)];});
if($r->[0]==200){send_json($sock,200,"{\"ok\":true,".$r->[1]."}");}else{send_err($sock,$r->[0],$r->[1]);}}
sub api_drive_move{my($sock,$headers,$body)=@_;my $d=send_body_json($body);
if(!$d){send_err($sock,400,"请求格式不正确");return;}
return unless drive_require_auth($sock,$headers,"",$d->{token});
my $folder=(defined $d->{folder}&&!ref($d->{folder}))?$d->{folder}:"";
my $r=with_lock(sub{my $m=drive_load();my $f=drive_find($m,$d->{id}||"");
return [404,"文件不存在或已被删除"] if !$f;
return [404,"目标文件夹不存在"] if $folder ne ""&&!drive_find_folder($m,$folder);
$f->{folder}=$folder;drive_save($m);return [200];});
if($r->[0]==200){send_json($sock,200,"{\"ok\":true}");}else{send_err($sock,$r->[0],$r->[1]);}}
sub api_drive_upload_start{my($sock,$headers,$body)=@_;my $d=send_body_json($body);
if(!$d){send_err($sock,400,"请求格式不正确");return;}
return unless drive_require_auth($sock,$headers,"",$d->{token});
my $size=$d->{size};my $name=sanitize_filename($d->{name});
my $folder=(defined $d->{folder}&&!ref($d->{folder}))?$d->{folder}:"";
my $resume_id=(defined $d->{resume_id}&&!ref($d->{resume_id})&&$d->{resume_id}=~/\A[0-9a-f]{24}\z/)?$d->{resume_id}:"";
if(!defined $size||ref($size)||$size!~/\A\d+\z/||$size<=0){send_err($sock,400,"请选择要上传的文件");return;}
if($size>$DRIVE_QUOTA){send_err($sock,413,"文件超过网盘总容量 8GB");return;}
my $id=$resume_id||rand_hex(12);my $path=drive_path($id);my $chunks=int(($size+$RELAY_CHUNK-1)/$RELAY_CHUNK);
my $r=with_lock(sub{my $m=drive_load();
if($resume_id){
my $f=drive_find($m,$resume_id);
return [404,"未传完的文件已过期或被删除，请重新上传"] if !$f;
return [409,"这个文件和未传完的对不上（名字或大小不同），请选原来的文件"] if int($f->{size})!=$size||($f->{name}||"") ne $name;
$f->{updated}=time();my $have=$f->{have}||("0"x int($f->{chunks}||0));
$f->{state}=($have!~/0/)?"ready":"uploading";drive_save($m);return [201,$have];}
return [404,"目标文件夹不存在"] if $folder ne ""&&!drive_find_folder($m,$folder);
return [507,"网盘空间不够了（总共 8GB），删点文件再传"] if drive_usage_bytes()+$size>$DRIVE_QUOTA;
return [507,"服务器空间已满（中转+网盘总配额 10GB），删点文件或等中转文件过期再传"] if total_usage_bytes()+$size>$RELAY_QUOTA;
my $free=free_bytes();
return [507,"服务器剩余空间不够（要预留 2GB 空闲）"] if defined $free&&$free-relay_tmp_unallocated(undef)-$size<$RELAY_MIN_FREE;
ensure_dirs();
open my $rf,">",$path or return [500,"服务器保存失败，请重试"];binmode $rf;chmod(0600,$path);
if(!truncate($rf,$size)){close $rf;unlink $path;return [507,"服务器剩余空间不够"];}
close $rf;
push @{$m->{files}},{id=>$id,name=>$name,size=>$size,created=>time(),updated=>time(),folder=>$folder,state=>"uploading",have=>("0"x$chunks),chunks=>$chunks,share_hash=>"",share_expires=>0};
drive_save($m);return [201,"0"x$chunks];});
if($r->[0]==201){send_json($sock,201,"{\"ok\":true,\"id\":".json_str($id).",\"chunk_size\":$RELAY_CHUNK,\"chunks\":$chunks,\"have\":".json_str($r->[1])."}");}
else{send_err($sock,$r->[0],$r->[1]);}}
sub api_drive_upload_chunk{my($sock,$headers,$query,$body,$cl)=@_;
return unless drive_require_auth($sock,$headers,$query,undef);
my $q=parse_form($query);my($id,$idx)=($q->{id}||"",$q->{index});
if($id!~/\A[0-9a-f]{24}\z/||!defined $idx||$idx!~/\A\d+\z/){send_err($sock,400,"分块请求不正确");return;}
$idx=int($idx);
my $auth=with_lock(sub{my $m=drive_load();my $f=drive_find($m,$id);
return [404,"文件不存在或已被删除"] if !$f;
return [400,"分块编号不正确"] if $idx>=int($f->{chunks}||0);
my $rest=int($f->{size})-$idx*$RELAY_CHUNK;my $want=$rest<$RELAY_CHUNK?$rest:$RELAY_CHUNK;
return [400,"分块大小不正确"] if $cl!=$want;
return [200];});
if($auth->[0]!=200){send_err($sock,$auth->[0],$auth->[1]);return;}
my $path=drive_path($id);
open my $fh,"+<",$path or do{send_err($sock,404,"文件不存在或已被删除");return;};binmode $fh;
seek($fh,$idx*$RELAY_CHUNK,0) or do{close $fh;send_err($sock,500,"服务器保存失败，请重试");return;};
my $off=0;my $ok=1;
while($off<length($body)){my $n=syswrite($fh,$body,length($body)-$off,$off);if(!defined $n||$n==0){$ok=0;last;}$off+=$n;}
close $fh;
if(!$ok||$off!=$cl){send_err($sock,500,"服务器保存失败，请重试");return;}
my $r=with_lock(sub{my $m=drive_load();my $f=drive_find($m,$id);
return [404,"文件不存在或已被删除"] if !$f;
my $have=$f->{have}||("0"x int($f->{chunks}||0));substr($have,$idx,1)="1";$f->{have}=$have;
my $done=($have!~/0/)?1:0;$f->{state}=$done?"ready":"uploading";$f->{updated}=time();drive_save($m);return [200,$done];});
if($r->[0]==200){send_json($sock,200,"{\"ok\":true,\"complete\":".($r->[1]?"true":"false")."}");}
else{send_err($sock,$r->[0],$r->[1]);}}
sub api_drive_delete{my($sock,$headers,$body)=@_;my $d=send_body_json($body);
if(!$d){send_err($sock,400,"请求格式不正确");return;}
return unless drive_require_auth($sock,$headers,"",$d->{token});
my $id=$d->{id}||"";
my $r=with_lock(sub{my $m=drive_load();my $f=drive_find($m,$id);
return [404,"文件不存在或已被删除"] if !$f;
my $p=drive_path($id);unlink $p if $p;unlink "$DRIVE_DIR/thumb-$id.jpg";
$m->{files}=[grep{($_->{id}||"") ne $id}@{$m->{files}}];drive_save($m);
return [200,drive_usage_json($m)];});
if($r->[0]==200){send_json($sock,200,"{\"ok\":true,".$r->[1]."}");}
else{send_err($sock,$r->[0],$r->[1]);}}
sub api_drive_rename{my($sock,$headers,$body)=@_;my $d=send_body_json($body);
if(!$d){send_err($sock,400,"请求格式不正确");return;}
return unless drive_require_auth($sock,$headers,"",$d->{token});
my $name=sanitize_filename($d->{name});
my $r=with_lock(sub{my $m=drive_load();my $f=drive_find($m,$d->{id}||"");
return [404,"文件不存在或已被删除"] if !$f;
$f->{name}=$name;drive_save($m);return [200,$name];});
if($r->[0]==200){send_json($sock,200,"{\"ok\":true,\"name\":".json_str($r->[1])."}");}
else{send_err($sock,$r->[0],$r->[1]);}}
sub api_drive_share{my($sock,$headers,$body)=@_;my $d=send_body_json($body);
if(!$d){send_err($sock,400,"请求格式不正确");return;}
return unless drive_require_auth($sock,$headers,"",$d->{token});
my $days=$d->{days};$days=7 unless defined $days&&!ref($days)&&$days=~/\A(0|1|7|30)\z/;
my $token=rand_hex(16);
my $r=with_lock(sub{my $m=drive_load();my $f=drive_find($m,$d->{id}||"");
return [404,"文件不存在或已被删除"] if !$f;
return [409,"文件还没上传完"] if ($f->{state}||"ready") ne "ready";
$f->{share_hash}=sha256_hex($token);$f->{share_expires}=$days?time()+$days*86400:0;
drive_save($m);return [200,int($f->{share_expires})];});
if($r->[0]==200){send_json($sock,200,"{\"ok\":true,\"share_url\":".json_str("/share/$token").",\"share_expires\":".int($r->[1])."}");}
else{send_err($sock,$r->[0],$r->[1]);}}
sub api_drive_unshare{my($sock,$headers,$body)=@_;my $d=send_body_json($body);
if(!$d){send_err($sock,400,"请求格式不正确");return;}
return unless drive_require_auth($sock,$headers,"",$d->{token});
my $r=with_lock(sub{my $m=drive_load();my $f=drive_find($m,$d->{id}||"");
return [404,"文件不存在或已被删除"] if !$f;
$f->{share_hash}="";$f->{share_expires}=0;drive_save($m);return [200];});
if($r->[0]==200){send_json($sock,200,"{\"ok\":true}");}
else{send_err($sock,$r->[0],$r->[1]);}}
my %MIME=(jpg=>"image/jpeg",jpeg=>"image/jpeg",png=>"image/png",gif=>"image/gif",webp=>"image/webp",mp4=>"video/mp4",webm=>"video/webm",mov=>"video/quicktime",mp3=>"audio/mpeg",pdf=>"application/pdf",txt=>"text/plain; charset=utf-8");
sub drive_mime{my($name)=@_;my($ext)=$name=~/\.([A-Za-z0-9]+)\z/;return $MIME{lc($ext||"")}||"application/octet-stream";}
sub drive_serve_file{my($sock,$headers,$f,$inline)=@_;
my $path=drive_path($f->{id});my $size=int($f->{size}||0);
open my $fh,"<",$path or do{send_err($sock,404,"文件不存在或已被删除");return;};binmode $fh;
my($start,$end)=(0,$size-1);my $code=200;
my $range=$headers->{range}||"";
if($range=~/\Abytes=(\d*)-(\d*)\z/&&($1 ne ""||$2 ne "")){
if($1 eq ""){my $n=int($2);$n=$size if $n>$size;$start=$size-$n;}
else{$start=int($1);$end=$2 eq ""?$size-1:int($2);$end=$size-1 if $end>=$size;}
if($start>$end||$start>=$size){close $fh;send_resp($sock,416,"text/plain; charset=utf-8","416",["Content-Range: bytes */$size"]);return;}
$code=206;}
my $len=$end-$start+1;
my $fallback=$f->{name};$fallback=~s/[^\x20-\x7e]/_/g;$fallback=~s/"/_/g;$fallback="file" unless length($fallback);
my $head="HTTP/1.1 $code ".($code==206?"Partial Content":"OK")."\r\nContent-Type: ".drive_mime($f->{name})."\r\nContent-Length: $len\r\nConnection: close\r\nAccept-Ranges: bytes\r\nCache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\nReferrer-Policy: no-referrer\r\nContent-Disposition: ".($inline?"inline":"attachment")."; filename=\"$fallback\"; filename*=UTF-8''".pct_encode($f->{name})."\r\n";
$head.="Content-Range: bytes $start-$end/$size\r\n" if $code==206;
$head.="\r\n";sock_write_all($sock,$head);
seek($fh,$start,0);my $left=$len;
while($left>0){my $chunk="";my $want=$left>1048576?1048576:$left;my $n=sysread($fh,$chunk,$want);last if !defined $n||$n==0;last if !sock_write_all($sock,$chunk);$left-=$n;}
close $fh;}
sub api_drive_download{my($sock,$headers,$query,$inline)=@_;
return unless drive_require_auth($sock,$headers,$query,undef);
my $q=parse_form($query);my $id=$q->{id}||"";
my $f=with_lock(sub{my $m=drive_load();my $file=drive_find($m,$id);
return ($file&&($file->{state}||"ready") eq "ready")?{%$file}:undef;});
if(!$f){send_err($sock,404,"文件不存在或还没上传完");return;}
alarm(21600);drive_serve_file($sock,$headers,$f,$inline);}
sub drive_share_find{my($token)=@_;return undef unless defined $token&&$token=~/\A[0-9a-f]{32}\z/;
my $hash=sha256_hex($token);my $now=time();
return with_lock(sub{my $m=drive_load();
for my $f(@{$m->{files}}){next unless ($f->{share_hash}||"") ne ""&&safe_eq($hash,$f->{share_hash});
return undef if int($f->{share_expires}||0)&&$now>int($f->{share_expires});
return undef if ($f->{state}||"ready") ne "ready";
return {%$f};}
return undef;});}
sub html_escape{my($s)=@_;$s="" unless defined $s;$s=~s/&/&amp;/g;$s=~s/</&lt;/g;$s=~s/>/&gt;/g;$s=~s/"/&quot;/g;return $s;}
sub api_drive_share_page{my($sock,$token)=@_;
my $f=drive_share_find($token);
if(!$f){send_resp($sock,404,"text/html; charset=utf-8","<!DOCTYPE html><html lang=\"zh-CN\"><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"><title>分享已失效</title></head><body style=\"font-family:system-ui;padding:40px 20px;text-align:center;color:#334155\"><h2>这个分享链接已失效</h2><p>可能已过期或被取消，请让分享的人重新发一个。</p></body></html>",["Cache-Control: no-store"]);return;}
my $name=html_escape($f->{name});my $size=int($f->{size}||0);
my $html="<!DOCTYPE html><html lang=\"zh-CN\"><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"><meta name=\"referrer\" content=\"no-referrer\"><title>文件分享</title></head><body style=\"font-family:system-ui;padding:40px 20px;text-align:center;color:#1e293b;background:linear-gradient(160deg,#dbeafe,#fce7f3);min-height:100vh;margin:0\"><div style=\"max-width:480px;margin:60px auto;background:rgba(255,255,255,.65);border-radius:20px;padding:32px 24px\"><h2 style=\"word-break:break-all\">$name</h2><p style=\"color:#52657c\">$size 字节</p><a href=\"/api/drive/share-download?token=$token\" style=\"display:inline-block;margin-top:12px;padding:14px 36px;border-radius:14px;background:#0284c7;color:#fff;text-decoration:none;font-weight:700\">下载文件</a></div></body></html>";
send_resp($sock,200,"text/html; charset=utf-8",$html,["Cache-Control: no-store","X-Content-Type-Options: nosniff","Referrer-Policy: no-referrer"]);}
sub api_drive_share_download{my($sock,$headers,$query)=@_;
my $q=parse_form($query);my $f=drive_share_find($q->{token}||"");
if(!$f){send_err($sock,404,"分享链接已失效");return;}
alarm(21600);drive_serve_file($sock,$headers,$f,0);}


# ---------- 网盘多选打包 zip（store 不压缩，流式写，支持 zip64/中文名） ----------
my @CRC_TABLE;
my $FAST_CRC=eval{require Compress::Zlib;1}?1:0;
sub crc32_update{my($crc,$data)=@_;
return Compress::Zlib::crc32($data,$crc) if $FAST_CRC;
if(!@CRC_TABLE){for my $n(0..255){my $c=$n;for(1..8){$c=($c&1)?(0xedb88320^($c>>1)):($c>>1);}push @CRC_TABLE,$c;}}
$crc^=0xffffffff;
for my $ch(split(//,$data)){$crc=$CRC_TABLE[($crc^ord($ch))&0xff]^($crc>>8);}
return $crc^0xffffffff;}
sub zip_dos_time{my($t)=@_;my @lt=localtime($t||time());
my $dos_time=($lt[2]<<11)|($lt[1]<<5)|int($lt[0]/2);
my $dos_date=(($lt[5]-80)<<9)|(($lt[4]+1)<<5)|$lt[3];
return ($dos_time,$dos_date);}
sub api_drive_zip{my($sock,$headers,$query)=@_;
return unless drive_require_auth($sock,$headers,$query,undef);
my $q=parse_form($query);
my @ids=grep{/\A[0-9a-f]{24}\z/}split(/,/,$q->{ids}||"");
my @fids=grep{/\A[0-9a-f]{24}\z/}split(/,/,$q->{folders}||"");
if(!@ids&&!@fids){send_err($sock,400,"先选要打包的文件");return;}
my $entries=with_lock(sub{my $m=drive_load();
my %folder_by_id=map{$_->{id}=>$_}@{$m->{folders}||[]};
my $path_of; $path_of=sub{my($fid)=@_;my @parts;my $cur=$fid;my %seen;
while($cur ne ""&&$folder_by_id{$cur}&&!$seen{$cur}++){unshift @parts,$folder_by_id{$cur}{name};$cur=$folder_by_id{$cur}{parent}||"";}
return join("/",@parts);};
my %want_folder=map{$_=>1}@fids;my $grew=1;
while($grew){$grew=0;for my $f(@{$m->{folders}||[]}){if($want_folder{$f->{parent}||""}&&!$want_folder{$f->{id}}){$want_folder{$f->{id}}=1;$grew=1;}}}
my @out;my %seen_id;
for my $f(@{$m->{files}}){next unless ($f->{state}||"ready") eq "ready";
my $sel=(grep{$_ eq $f->{id}}@ids)||$want_folder{$f->{folder}||""};
next unless $sel;next if $seen_id{$f->{id}}++;
my $dir=$path_of->($f->{folder}||"");
push @out,{id=>$f->{id},size=>int($f->{size}||0),created=>int($f->{created}||0),
arcname=>($dir ne ""?"$dir/":"").$f->{name}};}
return \@out;});
if(!@$entries){send_err($sock,404,"选的文件不存在或还没上传完");return;}
my $total=0;$total+=$_->{size} for @$entries;
# 同名去重
my %used_name;for my $e(@$entries){my $n=$e->{arcname};if($used_name{$n}){my $i=2;my $cand=$n;$cand=~s/(\.[^.]+)?\z/" ($i)".($1||"")/e;while($used_name{$cand}){$i++;$cand=$n;$cand=~s/(\.[^.]+)?\z/" ($i)".($1||"")/e;}$e->{arcname}=$cand;}$used_name{$e->{arcname}}=1;}
for my $e(@$entries){my $path=drive_path($e->{id});
my $probe;
if(!-f $path||!-r $path||!open($probe,"<",$path)){
send_err($sock,409,"文件「$e->{arcname}」读取失败，已取消打包");return;}
close $probe;}
alarm(21600);
my $zip_name="xiangbox-drive-".time().".zip";
sock_write_all($sock,"HTTP/1.1 200 OK\r\nContent-Type: application/zip\r\nConnection: close\r\nCache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\nReferrer-Policy: no-referrer\r\nContent-Disposition: attachment; filename=\"$zip_name\"\r\n\r\n");
my $offset=0;my @central;
for my $e(@$entries){
my $name=$e->{arcname};my $size=$e->{size};
my $zip64=$size>=0xffffffff?1:0;
my($dtime,$ddate)=zip_dos_time($e->{created});
my $extra=$zip64?pack("vvQQ",0x0001,16,0,0):"";
# 本地头：CRC/大小先写 0 + 数据描述符（流式边读边算 CRC），UTF-8 标志
my $local=pack("VvvvvvVVVvv",0x04034b50,$zip64?45:20,0x0808,0,$dtime,$ddate,0,0,0,length($name),length($extra)).$name.$extra;
sock_write_all($sock,$local);my $local_offset=$offset;$offset+=length($local);
my $crc=0;my $sent=0;
if(open my $fh,"<",drive_path($e->{id})){binmode $fh;
while(1){my $chunk="";my $n=sysread($fh,$chunk,1048576);last if !defined $n||$n==0;
$crc=crc32_update($crc,$chunk);sock_write_all($sock,$chunk);$sent+=$n;$offset+=$n;}
close $fh;}
my $desc=$zip64?pack("VVQQ",0x08074b50,$crc,$sent,$sent):pack("VVVV",0x08074b50,$crc,$sent,$sent);
sock_write_all($sock,$desc);$offset+=length($desc);
push @central,{name=>$name,crc=>$crc,size=>$sent,offset=>$local_offset,zip64=>$zip64,dtime=>$dtime,ddate=>$ddate};}
my $cd_start=$offset;
for my $c(@central){
my $extra="";
if($c->{zip64}||$c->{offset}>=0xffffffff){$extra=pack("vvQQQ",0x0001,24,$c->{size},$c->{size},$c->{offset});}
my $sz=$c->{zip64}?0xffffffff:$c->{size};
my $off=$c->{offset}>=0xffffffff?0xffffffff:$c->{offset};
my $rec=pack("VvvvvvvVVVvvvvvVV",0x02014b50,45,$c->{zip64}?45:20,0x0808,0,$c->{dtime},$c->{ddate},$c->{crc},$sz,$sz,length($c->{name}),length($extra),0,0,0,0,$off).$c->{name}.$extra;
sock_write_all($sock,$rec);$offset+=length($rec);}
my $cd_size=$offset-$cd_start;my $count=@central;
if($count>=0xffff||$cd_start>=0xffffffff||$cd_size>=0xffffffff){
my $eocd64=pack("VQvvVVQQQQ",0x06064b50,44,45,45,0,0,$count,$count,$cd_size,$cd_start);
sock_write_all($sock,$eocd64);
sock_write_all($sock,pack("VVVQ",0x07064b50,0,$offset,1));}
sock_write_all($sock,pack("VvvvvVVv",0x06054b50,0,0,$count>=0xffff?0xffff:$count,$count>=0xffff?0xffff:$count,$cd_size>=0xffffffff?0xffffffff:$cd_size,$cd_start>=0xffffffff?0xffffffff:$cd_start,0));}
sub api_drive_thumb{my($sock,$headers,$query)=@_;
return unless drive_require_auth($sock,$headers,$query,undef);
my $q=parse_form($query);my $id=$q->{id}||"";
my $f=with_lock(sub{my $m=drive_load();my $file=drive_find($m,$id);
return ($file&&($file->{state}||"ready") eq "ready")?{%$file}:undef;});
if(!$f||$f->{name}!~/\.(?:jpe?g|png|gif|webp)\z/i){send_err($sock,404,"没有缩略图");return;}
my $thumb="$DRIVE_DIR/thumb-$id.jpg";
if(!-s $thumb){
# 有 ffmpeg 才生成 320px 缩略图缓存；没有就退回原图（前端 lazy 加载）
my $src=drive_path($id);
if(int($f->{size}||0)<50*1024*1024&&-x "/usr/bin/ffmpeg"){
my $tmp="$thumb.tmp.$$.jpg";
local $SIG{CHLD}="DEFAULT";
system("/usr/bin/ffmpeg","-v","error","-y","-i",$src,"-vf","scale=min(320\\,iw):-2","-frames:v","1","-q:v","6",$tmp);
if(-s $tmp){chmod(0600,$tmp);rename($tmp,$thumb);}else{unlink $tmp;}}}
if(-s $thumb){my $data=slurp($thumb);
send_resp($sock,200,"image/jpeg",$data,["Cache-Control: private, max-age=86400","X-Content-Type-Options: nosniff"]);return;}
alarm(21600);drive_serve_file($sock,$headers,$f,1);}

# ---------- 扩展功能：远程下载/工具箱/剪贴板/相册音乐(复用网盘)/作业/游戏房/AI ----------
my $FEAT_FILE="$DATA/features.json";
my $AI_KEYS_FILE="$DATA/ai-keys.json";
sub json_encode{my($v)=@_;return "null" unless defined $v;my $r=ref($v);
if($r eq "HASH"){return "{".join(",",map{json_str($_).":".json_encode($v->{$_})}sort keys %$v)."}";}
if($r eq "ARRAY"){return "[".join(",",map{json_encode($_)}@$v)."]";}
require B;my $flags=B::svref_2object(\$v)->FLAGS;
if(($flags&(B::SVf_IOK()|B::SVf_NOK()))&&!($flags&B::SVf_POK())){return $v+0;}
return json_str($v);}
sub feat_load{ensure_dirs();my $raw=slurp($FEAT_FILE);my $m=(defined $raw&&length($raw))?json_decode($raw):undef;
$m={} unless ref($m) eq "HASH";
for my $k(qw(clip homework texts links remote status)){$m->{$k}=[] unless ref($m->{$k}) eq "ARRAY";}
$m->{games}={} unless ref($m->{games}) eq "HASH";return $m;}
sub feat_save{my($m)=@_;write_atomic($FEAT_FILE,json_encode($m),0600);}
sub feat_prune{my($m)=@_;my $now=time();
$m->{texts}=[grep{$now<=int($_->{expires}||0)}@{$m->{texts}}];
$m->{links}=[grep{!int($_->{expires}||0)||$now<=int($_->{expires})} @{$m->{links}}];
for my $code(keys %{$m->{games}}){delete $m->{games}{$code} if $now>int($m->{games}{$code}{expires}||0);}
$m->{remote}=[grep{($_->{state}||"") eq "downloading"||$now-int($_->{created}||0)<7*86400}@{$m->{remote}}];
while(@{$m->{remote}}>50){shift @{$m->{remote}};}}
sub feat_str{my($v,$max)=@_;return undef if !defined $v||ref($v);$v=trim($v);return undef if !length($v)||length($v)>$max;return $v;}
sub feat_auth_or_open{my($sock,$headers,$body_token)=@_;
# 网盘设了密码就必须登录；没设密码时开放（和自动配对链接同等信任，前端有警告）
my $token=drive_token_from($headers,"",$body_token);
my $r=with_lock(sub{my $m=drive_load();return [(ref($m->{password}) eq "HASH")?1:0,drive_authed($m,$token)?1:0];});
return 1 if !$r->[0]||$r->[1];
send_err($sock,401,"先登录网盘");return 0;}

# 剪贴板同步（最近 50 条）
sub api_clip_list{my($sock,$headers)=@_;return unless feat_auth_or_open($sock,$headers,undef);
my $r=with_lock(sub{my $m=feat_load();return $m->{clip};});
send_json($sock,200,"{\"ok\":true,\"items\":".json_encode($r)."}");}
sub api_clip_add{my($sock,$headers,$body)=@_;my $d=send_body_json($body)||{};
return unless feat_auth_or_open($sock,$headers,$d->{token});
my $text=feat_str($d->{text},20000);
if(!defined $text){send_err($sock,400,"文字不能为空或太长（最多 20000 字）");return;}
my $dev=feat_str($d->{device}||"设备",40)||"设备";
my $item={id=>rand_hex(8),text=>$text,device=>$dev,created=>time()};
with_lock(sub{my $m=feat_load();unshift @{$m->{clip}},$item;
$m->{clip}=[@{$m->{clip}}[0..($#{$m->{clip}}<49?$#{$m->{clip}}:49)]];feat_save($m);});
send_json($sock,201,"{\"ok\":true,\"item\":".json_encode($item)."}");}
sub api_clip_delete{my($sock,$headers,$body)=@_;my $d=send_body_json($body)||{};
return unless feat_auth_or_open($sock,$headers,$d->{token});
with_lock(sub{my $m=feat_load();
if($d->{clear}){$m->{clip}=[];}
else{my $id=$d->{id}||"";$m->{clip}=[grep{($_->{id}||"") ne $id}@{$m->{clip}}];}
feat_save($m);});
send_json($sock,200,"{\"ok\":true}");}

# 作业倒计时
sub api_homework_list{my($sock,$headers)=@_;
return unless drive_require_auth($sock,$headers,"",undef);
my $r=with_lock(sub{my $m=feat_load();return $m->{homework};});
send_json($sock,200,"{\"ok\":true,\"items\":".json_encode($r)."}");}
sub api_homework_save{my($sock,$headers,$body)=@_;my $d=send_body_json($body)||{};
return unless drive_require_auth($sock,$headers,"",$d->{token});
my $title=feat_str($d->{title},200);
my $subject=feat_str($d->{subject}||"",60)||"";
my $deadline=$d->{deadline};
if(!defined $title){send_err($sock,400,"作业名字不能为空");return;}
if(!defined $deadline||ref($deadline)||$deadline!~/\A\d+\z/){send_err($sock,400,"请选择截止时间");return;}
my $id=(defined $d->{id}&&!ref($d->{id})&&$d->{id}=~/\A[0-9a-f]{16}\z/)?$d->{id}:"";
my $r=with_lock(sub{my $m=feat_load();
if($id){for my $h(@{$m->{homework}}){if(($h->{id}||"") eq $id){
$h->{title}=$title;$h->{subject}=$subject;$h->{deadline}=int($deadline);
$h->{done}=$d->{done}?1:0;feat_save($m);return $h;}}
return undef;}
my $h={id=>rand_hex(8),title=>$title,subject=>$subject,deadline=>int($deadline),
done=>$d->{done}?1:0,created=>time()};
push @{$m->{homework}},$h;feat_save($m);return $h;});
if(!$r){send_err($sock,404,"这条作业不存在");return;}
send_json($sock,201,"{\"ok\":true,\"item\":".json_encode($r)."}");}
sub api_homework_delete{my($sock,$headers,$body)=@_;my $d=send_body_json($body)||{};
return unless drive_require_auth($sock,$headers,"",$d->{token});
with_lock(sub{my $m=feat_load();my $id=$d->{id}||"";
if($d->{toggle}){for my $h(@{$m->{homework}}){$h->{done}=$h->{done}?0:1 if ($h->{id}||"") eq $id;}}
else{$m->{homework}=[grep{($_->{id}||"") ne $id}@{$m->{homework}}];}
feat_save($m);});
send_json($sock,200,"{\"ok\":true}");}

# 工具箱：临时文字（阅后即焚）+ 短链接
sub api_tool_text_create{my($sock,$headers,$body)=@_;my $d=send_body_json($body)||{};
return unless drive_require_auth($sock,$headers,"",$d->{token});
my $text=feat_str($d->{text},50000);
if(!defined $text){send_err($sock,400,"文字不能为空或太长");return;}
my $hours=int($d->{expiry_hours}||24);$hours=1 if $hours<1;$hours=720 if $hours>720;
my $token=rand_hex(16);
with_lock(sub{my $m=feat_load();feat_prune($m);
push @{$m->{texts}},{token=>$token,text=>$text,burn=>$d->{burn}?1:0,
created=>time(),expires=>time()+$hours*3600};feat_save($m);});
send_json($sock,201,"{\"ok\":true,\"url\":\"/t/$token\",\"burn\":".($d->{burn}?"true":"false")."}");}
sub api_tool_text_page{my($sock,$token)=@_;
my $html="<!DOCTYPE html><html lang=\"zh-CN\"><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"><meta name=\"referrer\" content=\"no-referrer\"><title>临时文字</title></head><body style=\"font-family:system-ui;padding:40px 20px;color:#1e293b;background:linear-gradient(160deg,#dbeafe,#fce7f3);min-height:100vh;margin:0\"><div style=\"max-width:560px;margin:40px auto;background:rgba(255,255,255,.7);border-radius:20px;padding:28px 24px\"><h2>临时文字</h2><p style=\"color:#52657c\" id=\"hint\">点下面按钮查看。如果是阅后即焚，看完就会删除。</p><pre id=\"out\" style=\"white-space:pre-wrap;word-break:break-word;font:inherit;line-height:1.6\"></pre><button id=\"btn\" style=\"padding:14px 36px;border-radius:14px;background:#0284c7;color:#fff;border:0;font-weight:700;font-size:16px\">查看文字</button></div><script>document.getElementById('btn').onclick=async()=>{const r=await fetch('/api/tool/text-read',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({token:'$token'})});const d=await r.json().catch(()=>({}));if(!r.ok){document.getElementById('hint').textContent=d.error||'链接已失效';document.getElementById('btn').remove();return;}document.getElementById('out').textContent=d.text;document.getElementById('hint').textContent=d.burn?'已阅后即焚，这条文字已从服务器删除。':'有效期内可以重复打开。';document.getElementById('btn').remove();};</script></body></html>";
send_resp($sock,200,"text/html; charset=utf-8",$html,["Cache-Control: no-store","Referrer-Policy: no-referrer"]);}
sub api_tool_text_read{my($sock,$ip,$body)=@_;my $d=send_body_json($body)||{};
my $token=$d->{token}||"";
if($token!~/\A[0-9a-f]{32}\z/){send_err($sock,404,"链接已失效");return;}
if(send_rate_over("textread",$ip,60)){send_err($sock,429,"太频繁了，等几分钟");return;}
send_rate_bump("textread",$ip);
my $r=with_lock(sub{my $m=feat_load();feat_prune($m);
for my $i(0..$#{$m->{texts}}){my $t=$m->{texts}[$i];
if(safe_eq($t->{token}||"",$token)){my $out={text=>$t->{text},burn=>$t->{burn}?1:0};
if($t->{burn}){splice(@{$m->{texts}},$i,1);}
feat_save($m);return $out;}}
feat_save($m);return undef;});
if(!$r){send_err($sock,404,"链接已失效或已被查看删除");return;}
send_json($sock,200,"{\"ok\":true,\"text\":".json_str($r->{text}).",\"burn\":".($r->{burn}?"true":"false")."}");}
sub api_tool_link_create{my($sock,$headers,$body)=@_;my $d=send_body_json($body)||{};
return unless drive_require_auth($sock,$headers,"",$d->{token});
my $url=feat_str($d->{url},2000);
if(!defined $url||$url!~/\Ahttps?:\/\/[^\s]+\z/){send_err($sock,400,"只支持 http/https 链接");return;}
my $days=int($d->{expiry_days}||0);$days=0 if $days<0;$days=3650 if $days>3650;
my @chars=("a".."z","A".."Z","0".."9");
my $code="";
with_lock(sub{my $m=feat_load();feat_prune($m);
for(1..20){$code=join("",map{$chars[int(rand(@chars))]}1..6);
last unless grep{($_->{code}||"") eq $code}@{$m->{links}};}
push @{$m->{links}},{code=>$code,url=>$url,created=>time(),
expires=>$days?time()+$days*86400:0,clicks=>0};feat_save($m);});
send_json($sock,201,"{\"ok\":true,\"url\":\"/s/$code\",\"code\":".json_str($code)."}");}
sub api_tool_link_list{my($sock,$headers)=@_;
return unless drive_require_auth($sock,$headers,"",undef);
my $r=with_lock(sub{my $m=feat_load();feat_prune($m);feat_save($m);return $m->{links};});
send_json($sock,200,"{\"ok\":true,\"items\":".json_encode($r)."}");}
sub api_tool_link_delete{my($sock,$headers,$body)=@_;my $d=send_body_json($body)||{};
return unless drive_require_auth($sock,$headers,"",$d->{token});
with_lock(sub{my $m=feat_load();my $code=$d->{code}||"";
$m->{links}=[grep{($_->{code}||"") ne $code}@{$m->{links}}];feat_save($m);});
send_json($sock,200,"{\"ok\":true}");}
sub api_tool_link_go{my($sock,$code)=@_;
my $url=with_lock(sub{my $m=feat_load();feat_prune($m);
for my $l(@{$m->{links}}){if(($l->{code}||"") eq $code){
$l->{clicks}=int($l->{clicks}||0)+1;feat_save($m);return $l->{url};}}
feat_save($m);return undef;});
if(!$url){send_resp($sock,404,"text/plain; charset=utf-8","链接不存在或已过期",["Cache-Control: no-store"]);return;}
send_resp($sock,302,"text/plain; charset=utf-8","",["Location: $url","Cache-Control: no-store"]);}

# 远程下载：服务器后台下载到网盘「远程下载」文件夹（SSRF 防护 + 手动重定向逐跳校验）
sub remote_ip_blocked{my($ip)=@_;
return 0 if $ENV{XIANG_BOX_ALLOW_PRIVATE_REMOTE};
if($ip=~/\A(\d+)\.(\d+)\.(\d+)\.(\d+)\z/){my($a,$b)=($1,$2);
return 1 if $a==0||$a==10||$a==127||$a>=224;
return 1 if $a==169&&$b==254;
return 1 if $a==172&&$b>=16&&$b<=31;
return 1 if $a==192&&($b==168||$b==0||$b==2);
return 1 if $a==198&&($b==51||$b==18||$b==19);
return 1 if $a==203&&$b==0;
return 1 if $a==100&&$b>=64&&$b<=127;
return 0;}
# IPv6：只放行全局单播粗判，其余全拦
my $l=lc($ip);
return 1 if $l eq "::1"||$l=~/\Afe[89ab]/||$l=~/\Af[cd]/||$l=~/\Aff/||$l=~/\A::ffff:/;
return 0;}

# inet_aton 语义规范化：0177.0.0.1 / 0x7f.0.0.1 / 2130706433 / 127.1 等非规范写法
# 返回规范点分十进制；IP 样但非法返回 ""；普通域名返回 undef
sub remote_canon_ip{my($host)=@_;
return undef unless $host=~/\A(?:0[xX][0-9a-fA-F]+|\d+)(?:\.(?:0[xX][0-9a-fA-F]+|\d+))*\z/;
my @parts=split(/\./,$host);
return "" if @parts>4;
my @v;
for my $part(@parts){my $n;
if($part=~/\A0[xX]([0-9a-fA-F]+)\z/){$n=hex($1);}
elsif($part=~/\A0[0-7]+\z/&&length($part)>1){$n=oct($part);}
elsif($part=~/\A(0|[1-9]\d*)\z/){$n=$1+0;}
else{return "";} # 08/09 这类八进制非法写法直接拒
return "" if $n>0xffffffff;
push @v,$n;}
my @b;
if(@v==1){@b=(($v[0]>>24)&255,($v[0]>>16)&255,($v[0]>>8)&255,$v[0]&255);}
elsif(@v==2){return "" if $v[0]>255||$v[1]>0xffffff;
@b=($v[0],($v[1]>>16)&255,($v[1]>>8)&255,$v[1]&255);}
elsif(@v==3){return "" if $v[0]>255||$v[1]>255||$v[2]>0xffff;
@b=($v[0],$v[1],($v[2]>>8)&255,$v[2]&255);}
else{return "" if grep{$_>255}@v;@b=@v;}
return join(".",@b);}
sub remote_parse_url{my($url)=@_;return undef unless defined $url&&length($url)<=4000;
return undef if $url=~/[\s\x00-\x1f]/;
my($scheme,$host,$port,$path)=$url=~/\A(https?):\/\/([^\/:?#@]+)(?::(\d+))?(\/[^#]*)?\z/;
return undef unless $scheme;
$path="/" unless defined $path&&length($path);
$port=$port?int($port):($scheme eq "https"?443:80);
return undef if $port<1||$port>65535;
$host=lc($host);$host=~s/\.\z//;
return undef if $host=~/\A\[/; # 不支持 IPv6 字面量主机（避免绕过校验）
return {scheme=>$scheme,host=>$host,port=>$port,path=>$path,url=>$url};}
sub remote_resolve{my($host)=@_;
my $canon=remote_canon_ip($host);
if(defined $canon){return $canon eq ""?[]:[$canon];}
my @ips;
if(eval{require Socket;1}){
my($err,@res)=Socket::getaddrinfo($host,undef,{socktype=>Socket::SOCK_STREAM()});
if(!$err){for my $r(@res){my($e,$ip)=Socket::getnameinfo($r->{addr},Socket::NI_NUMERICHOST());
push @ips,$ip if !$e&&defined $ip;}}}
if(!@ips){my @h=gethostbyname($host);
if(@h>=5){for my $a(@h[4..$#h]){push @ips,join(".",unpack("C4",$a));}}}
my %seen;@ips=grep{!$seen{$_}++}@ips;
return \@ips;}
sub remote_validate{my($url)=@_;my $u=remote_parse_url($url);
return [undef,"只支持 http/https 直链，且链接里不能带账号密码"] unless $u;
my $ips=remote_resolve($u->{host});
return [undef,"域名解析失败：$u->{host}"] unless @$ips;
for my $ip(@$ips){return [undef,"这个地址指向内网/保留地址，已拦截"] if remote_ip_blocked($ip);}
$u->{ip}=$ips->[0];return [$u,undef];}
sub remote_curl_path{for my $p("/usr/bin/curl","/usr/local/bin/curl","/bin/curl"){return $p if -x $p;}
my $w=`command -v curl 2>/dev/null`;chomp $w;return $w if $w&&-x $w;return "";}
sub remote_update_job{my($id,$patch)=@_;
with_lock(sub{my $m=feat_load();
for my $j(@{$m->{remote}}){if(($j->{id}||"") eq $id){
for my $k(keys %$patch){$j->{$k}=$patch->{$k};}last;}}
feat_save($m);});}
sub remote_job_cancelled{my($id)=@_;
my $r=with_lock(sub{my $m=feat_load();
for my $j(@{$m->{remote}}){return $j->{cancel}?1:0 if ($j->{id}||"") eq $id;}
return 1;});return $r;}
sub remote_filename{my($headers,$url)=@_;my $name="";
if($headers=~/filename\*\s*=\s*UTF-8''([^;\r\n]+)/i){$name=url_decode($1);}
elsif($headers=~/filename\s*=\s*"([^"]+)"/i){$name=$1;}
elsif($headers=~/filename\s*=\s*([^;\r\n]+)/i){$name=trim($1);}
if(!length($name)){my $u=remote_parse_url($url);
if($u){my($p)=split(/\?/,$u->{path});$p=~s/.*\///;$name=url_decode($p);}}
$name=sanitize_filename($name);
$name="download.bin" if $name eq "file";
return $name;}
sub remote_finish_to_drive{my($job,$part,$name,$size)=@_;
my $r=with_lock(sub{my $m=drive_load();
my $folder;
for my $f(@{$m->{folders}||[]}){if(($f->{name}||"") eq "远程下载"&&($f->{parent}||"") eq ""){$folder=$f;last;}}
if(!$folder){$folder={id=>rand_hex(12),name=>"远程下载",parent=>"",created=>time()};
push @{$m->{folders}},$folder;}
my %taken;for my $f(@{$m->{files}}){$taken{$f->{name}}=1 if ($f->{folder}||"") eq $folder->{id};}
my $final=$name;my $n=1;
while($taken{$final}){$n++;my($base,$ext)=$name=~/\A(.*?)(\.[^.]+)?\z/;
$final=$base." ($n)".($ext||"");}
my $id=rand_hex(12);my $dest=drive_path($id);
if(!rename($part,$dest)){return [undef,"保存到网盘失败"];}
chmod(0600,$dest);
my $chunks=int(($size+$RELAY_CHUNK-1)/$RELAY_CHUNK);$chunks=1 if $chunks<1;
push @{$m->{files}},{id=>$id,name=>$final,size=>$size,created=>time(),updated=>time(),
folder=>$folder->{id},state=>"ready",have=>("1"x$chunks),chunks=>$chunks,
share_hash=>"",share_expires=>0};
drive_save($m);return [$id,$final];});
return $r;}
sub remote_worker{my($job)=@_;my $id=$job->{id};$SIG{CHLD}='DEFAULT';$SIG{ALRM}='DEFAULT';
my $part="$DRIVE_DIR/remote-$id.part";my $hdr="$DRIVE_DIR/remote-$id.hdr";
my $fail=sub{my($msg)=@_;unlink $part;unlink $hdr;
remote_update_job($id,{state=>"failed",error=>$msg,finished=>time()});exit 0;};
my $max=$DRIVE_QUOTA-drive_usage_bytes();
my $tm=$RELAY_QUOTA-total_usage_bytes();$max=$tm if $tm<$max;
my $free=free_bytes();if(defined $free){my $fm=$free-$RELAY_MIN_FREE;$max=$fm if $fm<$max;}
$fail->("网盘/服务器空间不够") if $max<=0;
my $url=$job->{url};my $curl=remote_curl_path();
my $has_ssl=eval{require IO::Socket::SSL;1}?1:0;
for my $hop(0..5){
my($u,$err)=@{remote_validate($url)};
$fail->($err) if $err;
unlink $hdr;
my $pid=fork();
if(!defined $pid){$fail->("服务器忙，稍后再试");}
if($pid==0){
open STDOUT,">","/dev/null";open STDERR,">","/dev/null";
if($curl){
my @args=($curl,"-sS","--proto","=http,https","--max-redirs","0",
"--connect-timeout","20","--max-time","21600","--max-filesize","$max",
"-A","Mozilla/5.0 (compatible; XiangBox/1.0)",
"-D",$hdr,"-o",$part);
# 钉住已校验 IP 防 DNS 重绑定；https 仍按域名校验证书
push @args,"--resolve","$u->{host}:$u->{port}:$u->{ip}";
push @args,"--",$url;
exec @args;exit 127;
}else{
# 无 curl：http 用纯 Perl；https 需要 IO::Socket::SSL
my $sock;
if($u->{scheme} eq "https"){
if(!$has_ssl){exit 126;}
$sock=IO::Socket::SSL->new(PeerAddr=>$u->{ip},PeerPort=>$u->{port},
SSL_hostname=>$u->{host},Timeout=>30);
}else{
$sock=IO::Socket::INET->new(PeerAddr=>$u->{ip},PeerPort=>$u->{port},
Proto=>"tcp",Timeout=>30);
}
exit 125 unless $sock;
$sock->autoflush(1);
my $host_hdr=$u->{host}.(($u->{port}==80||$u->{port}==443)?"":":$u->{port}");
print $sock "GET $u->{path} HTTP/1.1\r\nHost: $host_hdr\r\nUser-Agent: XiangBox/1.0\r\nAccept: */*\r\nConnection: close\r\n\r\n";
open my $hf,">",$hdr or exit 124;binmode $hf;
open my $bf,">",$part or exit 124;binmode $bf;
my $buf="";my $head_done=0;my $got=0;
while(1){my $chunk="";my $n=sysread($sock,$chunk,262144);last if !defined $n||$n==0;
if(!$head_done){$buf.=$chunk;my $i=index($buf,"\r\n\r\n");
if($i>=0){print $hf substr($buf,0,$i+4);my $rest=substr($buf,$i+4);
$head_done=1;$buf="";
if(length($rest)){print $bf $rest;$got+=length($rest);}}}
else{print $bf $chunk;$got+=length($chunk);}
exit 123 if $got>$max;}
close $hf;close $bf;close $sock;exit 0;
}}
# 父进程监控进度/取消/超限
my $status;
while(1){
my $w=waitpid($pid,1); # WNOHANG
my $size=(stat($part))[7]||0;
remote_update_job($id,{got=>$size+0});
if(remote_job_cancelled($id)){kill "TERM",$pid;waitpid($pid,0);
unlink $part;unlink $hdr;
remote_update_job($id,{state=>"cancelled",error=>"已取消",finished=>time()});
exit 0;}
if($size>$max){kill "TERM",$pid;waitpid($pid,0);
$fail->("文件超过网盘剩余空间，已停止");}
if($w==$pid){$status=$?;last;}
select(undef,undef,undef,1);
}
my $exit=$status>>8;
if($exit==126){$fail->("这台服务器没有 curl 也没有 SSL 模块，https 链接下不了（http 可以）");}
if($exit==127){$fail->("服务器下载工具启动失败");}
my $headers=slurp($hdr)||"";
my($code)=$headers=~/\AHTTP\/[\d.]+ (\d+)/;
if($curl&&$exit!=0&&!$code){$fail->("下载失败（网络或链接问题，退出码 $exit）");}
if(!$code){$fail->("对方服务器没有正常响应");}
if($code>=300&&$code<400){
my($loc)=$headers=~/^Location:\s*(\S+)/mi;
$fail->("重定向次数太多或地址不对") if $hop>=5||!$loc;
if($loc=~/\A\//){$url="$u->{scheme}://$u->{host}".(($u->{port}==80||$u->{port}==443)?"":":$u->{port}").$loc;}
elsif($loc=~/\Ahttps?:\/\//){$url=$loc;}
else{my $base=$u->{path};$base=~s/[^\/]*\z//;
$url="$u->{scheme}://$u->{host}".(($u->{port}==80||$u->{port}==443)?"":":$u->{port}").$base.$loc;}
unlink $part;next;
}
if($code<200||$code>=300){$fail->("对方服务器返回 $code，下不了");}
my $size=(stat($part))[7]||0;
my($cl)=$headers=~/^Content-Length:\s*(\d+)/mi;
if(defined $cl&&int($cl)!=$size&&$headers!~/Transfer-Encoding:\s*chunked/i){
# curl 正常结束时大小应一致；不一致视为中断
$fail->("下载中断（只下了 $size / $cl 字节）") if $size<int($cl);
}
if($size<=0){$fail->("下到的文件是空的");}
my $name=remote_filename($headers,$url);
unlink $hdr;
my($fid,$final)=@{remote_finish_to_drive($job,$part,$name,$size)};
if(!$fid){unlink $part;$fail->($final);}
remote_update_job($id,{state=>"done",name=>$final,size=>$size+0,got=>$size+0,
file_id=>$fid,error=>"",finished=>time()});
exit 0;
}
$fail->("重定向次数太多");
}
sub api_remote_start{my($sock,$headers,$body)=@_;my $d=send_body_json($body)||{};
return unless drive_require_auth($sock,$headers,"",$d->{token});
my $url=feat_str($d->{url},4000);
if(!defined $url){send_err($sock,400,"把下载链接贴进来");return;}
my($u,$err)=@{remote_validate($url)};
if($err){send_err($sock,400,$err);return;}
my $job={id=>rand_hex(12),url=>$url,name=>"",size=>0,got=>0,state=>"downloading",
error=>"",cancel=>0,created=>time(),finished=>0,file_id=>""};
my $busy=with_lock(sub{my $m=feat_load();feat_prune($m);
my $active=grep{($_->{state}||"") eq "downloading"}@{$m->{remote}};
return 1 if $active>=3;
push @{$m->{remote}},$job;feat_save($m);return 0;});
if($busy){send_err($sock,429,"同时最多下 3 个，等现有的下完");return;}
my $pid=fork();
if(!defined $pid){remote_update_job($job->{id},{state=>"failed",error=>"服务器忙"});
send_err($sock,500,"服务器忙，稍后再试");return;}
if($pid==0){
# 子进程：脱离请求连接后台下载
close $sock;
eval{require POSIX;POSIX::setsid();};
open STDIN,"<","/dev/null";open STDOUT,">","/dev/null";open STDERR,">","/dev/null";
alarm(21600+600);
remote_worker($job);
exit 0;
}
send_json($sock,201,"{\"ok\":true,\"job\":".json_encode($job)."}");}
sub api_remote_list{my($sock,$headers)=@_;
return unless drive_require_auth($sock,$headers,"",undef);
my $r=with_lock(sub{my $m=feat_load();feat_prune($m);
# 刷新进行中任务的已下大小
for my $j(@{$m->{remote}}){if(($j->{state}||"") eq "downloading"){
my $s=(stat("$DRIVE_DIR/remote-$j->{id}.part"))[7];
$j->{got}=$s+0 if defined $s;}}
feat_save($m);return $m->{remote};});
my $curl=remote_curl_path()?1:0;
my $ssl=eval{require IO::Socket::SSL;1}?1:0;
send_json($sock,200,"{\"ok\":true,\"items\":".json_encode($r).
",\"has_curl\":".($curl?"true":"false").",\"has_ssl\":".($ssl?"true":"false")."}");}
sub api_remote_cancel{my($sock,$headers,$body)=@_;my $d=send_body_json($body)||{};
return unless drive_require_auth($sock,$headers,"",$d->{token});
with_lock(sub{my $m=feat_load();
if($d->{clear}){$m->{remote}=[grep{($_->{state}||"") eq "downloading"}@{$m->{remote}}];}
else{for my $j(@{$m->{remote}}){$j->{cancel}=1 if ($j->{id}||"") eq ($d->{id}||"");}}
feat_save($m);});
send_json($sock,200,"{\"ok\":true}");}

# 游戏房：你画我猜 + 转盘 + 投票（链接即访问，24 小时过期）
my @GAME_WORDS=("苹果","西瓜","月亮","太阳","小猫","小狗","飞机","汽车","房子","大树","花朵","雨伞","眼镜","书包","手机","电脑","蛋糕","冰淇淋","足球","篮球","吉他","钢琴","火车","轮船","星星","云朵","雪人","灯笼","风筝","气球","香蕉","草莓","葡萄","熊猫","兔子","乌龟","蝴蝶","蜜蜂","大象","长颈鹿","企鹅","海豚","章鱼","螃蟹","钥匙","剪刀","牙刷","帽子","鞋子","手套","围巾","自行车","摩托车","火箭","机器人","城堡","桥梁","瀑布","彩虹","火山","沙漠","森林","海洋","岛屿","饺子","面条","包子","粽子","月饼","汤圆","火锅","烧烤","奶茶","咖啡");
sub game_code_new{my @c=("a".."z","2".."9");return join("",map{$c[int(rand(@c))]}1..6);}
sub game_public{my($g,$me)=@_;
my $is_drawer=($g->{drawer}||"") eq $me;
my @players=map{{id=>$_->{id},name=>$_->{name},score=>int($_->{score}||0),
drawer=>(($_->{id}||"") eq ($g->{drawer}||""))?1:0}}@{$g->{players}||[]};
return {code=>$g->{code},state=>$g->{state},round=>int($g->{round}||0),
players=>\@players,is_drawer=>$is_drawer?1:0,
word=>$is_drawer?($g->{word}||""):"",
word_hint=>($g->{word}?("共 ".int(length($g->{word})/3)." 个字"):""),
strokes=>$g->{strokes}||[],chat=>$g->{chat}||[],
wheel=>$g->{wheel}||{options=>[],result=>""},
vote=>$g->{vote}||{title=>"",options=>[],votes=>{}},
expires=>int($g->{expires}||0)};}
sub game_get_locked{my($m,$code)=@_;feat_prune($m);
return $m->{games}{$code};}
sub api_game_create{my($sock,$ip,$body)=@_;my $d=send_body_json($body)||{};
if(send_rate_over("gamecreate",$ip,30)){send_err($sock,429,"建房太频繁了");return;}
send_rate_bump("gamecreate",$ip);
my $name=feat_str($d->{name}||"房主",24)||"房主";
my $pid=rand_hex(8);my $code="";
my $g=with_lock(sub{my $m=feat_load();feat_prune($m);
for(1..30){$code=game_code_new();last unless $m->{games}{$code};}
my $game={code=>$code,state=>"waiting",round=>0,drawer=>"",word=>"",
players=>[{id=>$pid,name=>$name,score=>0,seen=>time()}],
strokes=>[],chat=>[],wheel=>{options=>[],result=>""},
vote=>{title=>"",options=>[],votes=>{}},
created=>time(),expires=>time()+86400};
$m->{games}{$code}=$game;feat_save($m);return $game;});
send_json($sock,201,"{\"ok\":true,\"code\":".json_str($code).
",\"player_id\":".json_str($pid).",\"url\":\"/game/$code\"".
",\"game\":".json_encode(game_public($g,$pid))."}");}
sub api_game_join{my($sock,$body)=@_;my $d=send_body_json($body)||{};
my $code=lc($d->{code}||"");my $name=feat_str($d->{name}||"朋友",24)||"朋友";
my $pid=(defined $d->{player_id}&&!ref($d->{player_id})&&$d->{player_id}=~/\A[0-9a-f]{16}\z/)?$d->{player_id}:"";
my $r=with_lock(sub{my $m=feat_load();my $g=game_get_locked($m,$code);
return [404,"房间不存在或已过期"] unless $g;
my $found;
for my $p(@{$g->{players}}){if($pid&&($p->{id}||"") eq $pid){$found=$p;$p->{seen}=time();$p->{name}=$name;}}
if(!$found){return [409,"房间满了（最多 12 人）"] if @{$g->{players}}>=12;
$pid=rand_hex(8);
push @{$g->{players}},{id=>$pid,name=>$name,score=>0,seen=>time()};}
$g->{expires}=time()+86400;feat_save($m);
return [200,$pid,game_public($g,$pid)];});
if($r->[0]!=200){send_err($sock,$r->[0],$r->[1]);return;}
send_json($sock,200,"{\"ok\":true,\"player_id\":".json_str($r->[1]).
",\"game\":".json_encode($r->[2])."}");}
sub api_game_state{my($sock,$query)=@_;my $q=parse_form($query);
my $code=lc($q->{code}||"");my $pid=$q->{player_id}||"";
my $r=with_lock(sub{my $m=feat_load();my $g=game_get_locked($m,$code);
return undef unless $g;
for my $p(@{$g->{players}}){$p->{seen}=time() if ($p->{id}||"") eq $pid;}
feat_save($m);return game_public($g,$pid);});
if(!$r){send_err($sock,404,"房间不存在或已过期");return;}
send_json($sock,200,"{\"ok\":true,\"game\":".json_encode($r)."}");}
sub api_game_action{my($sock,$body)=@_;my $d=send_body_json($body)||{};
my $code=lc($d->{code}||"");my $pid=$d->{player_id}||"";
my $action=$d->{action}||"";
my $r=with_lock(sub{my $m=feat_load();my $g=game_get_locked($m,$code);
return [404,"房间不存在或已过期"] unless $g;
my $me;for my $p(@{$g->{players}}){$me=$p if ($p->{id}||"") eq $pid;}
return [403,"先加入房间"] unless $me;
$me->{seen}=time();$g->{expires}=time()+86400;
if($action eq "start"){
return [409,"至少 2 个人才能开始"] if @{$g->{players}}<2;
my @ids=map{$_->{id}}@{$g->{players}};
my $idx=0;
if($g->{drawer}){for my $i(0..$#ids){$idx=($i+1)%@ids if $ids[$i] eq $g->{drawer};}}
$g->{drawer}=$ids[$idx];
$g->{word}=$GAME_WORDS[int(rand(@GAME_WORDS))];
$g->{state}="drawing";$g->{round}=int($g->{round}||0)+1;$g->{strokes}=[];
push @{$g->{chat}},{name=>"系统",text=>"第 $g->{round} 轮开始，画手画画，其他人猜！",created=>time()};
}
elsif($action eq "stroke"){
return [403,"只有画手能画"] unless ($g->{drawer}||"") eq $pid;
my $pts=$d->{points};
return [400,"笔画不对"] unless ref($pts) eq "ARRAY"&&@$pts<=500;
my @clean;
for my $pt(@$pts){next unless ref($pt) eq "ARRAY"&&@$pt>=2;
my($x,$y)=($pt->[0],$pt->[1]);
next if ref($x)||ref($y)||$x!~/\A-?\d+(\.\d+)?\z/||$y!~/\A-?\d+(\.\d+)?\z/;
$x=0 if $x<0;$x=1 if $x>1;$y=0 if $y<0;$y=1 if $y>1;
push @clean,[$x+0,$y+0];}
my $color=(defined $d->{color}&&!ref($d->{color})&&$d->{color}=~/\A#[0-9a-fA-F]{6}\z/)?$d->{color}:"#1e293b";
push @{$g->{strokes}},{color=>$color,width=>int($d->{width}||4),points=>\@clean};
while(@{$g->{strokes}}>300){shift @{$g->{strokes}};}
}
elsif($action eq "clear"){
return [403,"只有画手能清屏"] unless ($g->{drawer}||"") eq $pid;
$g->{strokes}=[];
}
elsif($action eq "guess"){
my $text=feat_str($d->{text},100);
return [400,"猜测不能为空"] unless defined $text;
my $correct=0;
if(($g->{state}||"") eq "drawing"&&($g->{drawer}||"") ne $pid
&&$text eq ($g->{word}||"")){$correct=1;}
push @{$g->{chat}},{name=>$me->{name},text=>$text,created=>time(),
correct=>$correct};
if($correct){
$me->{score}=int($me->{score}||0)+10;
for my $p(@{$g->{players}}){$p->{score}=int($p->{score}||0)+5
if ($p->{id}||"") eq ($g->{drawer}||"");}
push @{$g->{chat}},{name=>"系统",
text=>"$me->{name} 猜对了！答案是「$g->{word}」",created=>time()};
$g->{state}="waiting";$g->{word}="";
}
while(@{$g->{chat}}>100){shift @{$g->{chat}};}
}
elsif($action eq "wheel"){
my $opts=$d->{options};
return [400,"转盘至少 2 个选项"] unless ref($opts) eq "ARRAY"&&@$opts>=2&&@$opts<=24;
my @clean;for my $o(@$opts){my $s=feat_str($o,40);push @clean,$s if defined $s;}
return [400,"转盘至少 2 个选项"] if @clean<2;
my $result=$clean[int(rand(@clean))];
$g->{wheel}={options=>\@clean,result=>$result,by=>$me->{name},created=>time()};
push @{$g->{chat}},{name=>"系统",text=>"转盘结果：$result",created=>time()};
}
elsif($action eq "vote-create"){
my $title=feat_str($d->{title},100);
my $opts=$d->{options};
return [400,"投票标题和选项不能为空"] unless defined $title&&ref($opts) eq "ARRAY"&&@$opts>=2&&@$opts<=12;
my @clean;for my $o(@$opts){my $s=feat_str($o,60);push @clean,$s if defined $s;}
return [400,"投票至少 2 个选项"] if @clean<2;
$g->{vote}={title=>$title,options=>\@clean,votes=>{},created=>time()};
push @{$g->{chat}},{name=>"系统",text=>"新投票：$title",created=>time()};
}
elsif($action eq "vote"){
my $idx=$d->{index};
return [400,"选项不对"] unless defined $idx&&!ref($idx)&&$idx=~/\A\d+\z/
&&int($idx)<@{$g->{vote}{options}||[]};
$g->{vote}{votes}{$pid}=int($idx);
}
else{return [400,"未知操作"];}
feat_save($m);return [200,game_public($g,$pid)];});
if($r->[0]!=200){send_err($sock,$r->[0],$r->[1]);return;}
send_json($sock,200,"{\"ok\":true,\"game\":".json_encode($r->[1])."}");}

# AI 聊天：用户自己的 DeepSeek/Gemini key，服务器代理（key 不回浏览器）
sub ai_keys_load{ensure_dirs();my $raw=slurp($AI_KEYS_FILE);
my $m=(defined $raw&&length($raw))?json_decode($raw):undef;
return (ref($m) eq "HASH")?$m:{};}
sub ai_keys_save{my($m)=@_;write_atomic($AI_KEYS_FILE,json_encode($m),0600);}
sub ai_mask{my($k)=@_;return "" unless $k;
return substr($k,0,3)."••••".(length($k)>4?substr($k,-4):"");}
sub api_ai_status{my($sock,$headers)=@_;
return unless drive_require_auth($sock,$headers,"",undef);
my $keys=with_lock(sub{return ai_keys_load();});
my $curl=remote_curl_path()?1:0;
my $ssl=eval{require IO::Socket::SSL;1}?1:0;
send_json($sock,200,"{\"ok\":true,\"deepseek\":".json_str(ai_mask($keys->{deepseek}||"")).
",\"gemini\":".json_str(ai_mask($keys->{gemini}||"")).
",\"has_curl\":".($curl?"true":"false").",\"has_ssl\":".($ssl?"true":"false")."}");}
sub api_ai_key_set{my($sock,$headers,$body)=@_;my $d=send_body_json($body)||{};
return unless drive_require_auth($sock,$headers,"",$d->{token});
my $provider=$d->{provider}||"";
if($provider ne "deepseek"&&$provider ne "gemini"){send_err($sock,400,"模型不对");return;}
my $key=defined $d->{key}&&!ref($d->{key})?trim($d->{key}):"";
if(length($key)&&($key=~/\s/||length($key)<10||length($key)>300)){
send_err($sock,400,"key 看起来不对，检查一下有没有复制完整");return;}
with_lock(sub{my $keys=ai_keys_load();
if(length($key)){$keys->{$provider}=$key;}else{delete $keys->{$provider};}
ai_keys_save($keys);});
send_json($sock,200,"{\"ok\":true,\"masked\":".json_str(ai_mask($key))."}");}
sub ai_http_post{my($url,$headers,$payload)=@_;
# 返回 [status, body] 或 [0, 错误信息]。优先 curl；无 curl 时 https 需 IO::Socket::SSL
my $curl=remote_curl_path();
my $tmp="$DATA/.ai-req-$$.json";
write_atomic($tmp,$payload,0600);
if($curl){
my @args=($curl,"-sS","--max-time","150","--connect-timeout","20",
"-w","\n%{http_code}","-H","Content-Type: application/json");
for my $h(@$headers){push @args,"-H",$h;}
push @args,"--data-binary","\@$tmp","--",$url;
my $out="";
if(open my $fh,"-|",@args){local $/;$out=<$fh>;close $fh;}
unlink $tmp;
if(!defined $out||$out!~/\n(\d{3})\z/){return [0,"连不上模型服务器（网络问题或服务器没有出网工具）"];}
my $code=$1;$out=~s/\n\d{3}\z//;
return [int($code),$out];
}
unlink $tmp;
my $u=remote_parse_url($url);
return [0,"模型地址不对"] unless $u;
if($u->{scheme} eq "https"&&!eval{require IO::Socket::SSL;1}){
return [0,"这台服务器没有 curl 也没有 SSL 模块，连不上模型 API"];}
my $ips=remote_resolve($u->{host});
return [0,"模型域名解析失败"] unless @$ips;
my $sock;
if($u->{scheme} eq "https"){
$sock=IO::Socket::SSL->new(PeerAddr=>$ips->[0],PeerPort=>$u->{port},
SSL_hostname=>$u->{host},Timeout=>30);
}else{
$sock=IO::Socket::INET->new(PeerAddr=>$ips->[0],PeerPort=>$u->{port},
Proto=>"tcp",Timeout=>30);
}
return [0,"连不上模型服务器"] unless $sock;
$sock->autoflush(1);
my $req="POST $u->{path} HTTP/1.1\r\nHost: $u->{host}\r\nContent-Type: application/json\r\n";
for my $h(@$headers){$req.="$h\r\n";}
$req.="Content-Length: ".length($payload)."\r\nConnection: close\r\n\r\n".$payload;
print $sock $req;
my $resp="";while(1){my $c="";my $n=sysread($sock,$c,65536);
last if !defined $n||$n==0;$resp.=$c;last if length($resp)>4194304;}
close $sock;
my($code)=$resp=~/\AHTTP\/[\d.]+ (\d+)/;
my $i=index($resp,"\r\n\r\n");
return [0,"模型服务器响应不对"] unless $code&&$i>=0;
my $resp_body=substr($resp,$i+4);
if($resp=~/Transfer-Encoding:\s*chunked/i){
my $decoded="";my $rest=$resp_body;
while($rest=~/\A([0-9a-fA-F]+)\r\n/){my $len=hex($1);
last if $len==0;$decoded.=substr($rest,length($1)+2,$len);
$rest=substr($rest,length($1)+2+$len+2);}
$resp_body=$decoded;}
return [int($code),$resp_body];}
sub api_ai_chat{my($sock,$ip,$headers,$body)=@_;my $d=send_body_json($body)||{};
return unless drive_require_auth($sock,$headers,"",$d->{token});
if(send_rate_over("aichat",$ip,120)){send_err($sock,429,"问太快了，等几分钟");return;}
send_rate_bump("aichat",$ip);
my $provider=$d->{provider}||"";
if($provider ne "deepseek"&&$provider ne "gemini"){send_err($sock,400,"先选模型");return;}
my $model=feat_str($d->{model}||"",80);
if(!defined $model||$model!~/\A[A-Za-z0-9._-]+\z/){send_err($sock,400,"模型名不对");return;}
my $msgs=$d->{messages};
if(ref($msgs) ne "ARRAY"||!@$msgs||@$msgs>40){send_err($sock,400,"对话内容不对");return;}
my @clean;
for my $msg(@$msgs){next unless ref($msg) eq "HASH";
my $role=$msg->{role}||"";next unless $role=~/\A(system|user|assistant)\z/;
my $content=feat_str($msg->{content},20000);next unless defined $content;
push @clean,{role=>$role,content=>$content};}
if(!@clean){send_err($sock,400,"先输入问题");return;}
my $max_tokens=int($d->{max_tokens}||2000);
$max_tokens=100 if $max_tokens<100;$max_tokens=4000 if $max_tokens>4000;
my $keys=with_lock(sub{return ai_keys_load();});
my $key=$keys->{$provider}||"";
if(!$key){send_err($sock,400,"还没填这个模型的 API key，点设置填一下");return;}
my($url,@hdrs,$payload);
if($provider eq "deepseek"){
my $base=$ENV{XIANG_BOX_AI_DEEPSEEK_BASE}||"https://api.deepseek.com";
$url="$base/chat/completions";
@hdrs=("Authorization: Bearer $key");
$payload=json_encode({model=>$model,messages=>\@clean,
max_tokens=>$max_tokens,stream=>0});
}else{
my $base=$ENV{XIANG_BOX_AI_GEMINI_BASE}||"https://generativelanguage.googleapis.com";
$url="$base/v1beta/models/$model:generateContent";
@hdrs=("x-goog-api-key: $key");
my @contents;my $system="";
for my $msg(@clean){
if($msg->{role} eq "system"){$system.=$msg->{content}."\n";}
else{push @contents,{role=>$msg->{role} eq "assistant"?"model":"user",
parts=>[{text=>$msg->{content}}]};}}
my $req={contents=>\@contents,
generationConfig=>{maxOutputTokens=>$max_tokens}};
$req->{systemInstruction}={parts=>[{text=>$system}]} if length($system);
$payload=json_encode($req);
}
alarm(180);
my($code,$resp)=@{ai_http_post($url,\@hdrs,$payload)};
alarm(0);
if(!$code){send_err($sock,502,$resp);return;}
my $data=json_decode($resp);
if($code<200||$code>=300){
my $msg="模型 API 返回 $code";
if(ref($data) eq "HASH"){
$msg=$data->{error}{message} if ref($data->{error}) eq "HASH"&&$data->{error}{message};
$msg=$data->{error} if defined $data->{error}&&!ref($data->{error});}
$msg=substr($msg,0,300);
send_err($sock,502,$msg);return;}
my($text,$usage)=("",undef);
if($provider eq "deepseek"){
$text=$data->{choices}[0]{message}{content}||"" if ref($data) eq "HASH";
$usage=$data->{usage} if ref($data) eq "HASH";
}else{
if(ref($data) eq "HASH"&&ref($data->{candidates}) eq "ARRAY"){
for my $part(@{$data->{candidates}[0]{content}{parts}||[]}){
$text.=$part->{text}||"";}}
$usage=$data->{usageMetadata} if ref($data) eq "HASH";
}
if(!length($text)){send_err($sock,502,"模型没返回内容，换个问法再试");return;}
send_json($sock,200,"{\"ok\":true,\"text\":".json_str($text).
",\"usage\":".json_encode($usage)."}");}
sub api_ai_balance{my($sock,$headers)=@_;
return unless drive_require_auth($sock,$headers,"",undef);
my $keys=with_lock(sub{return ai_keys_load();});
my $key=$keys->{deepseek}||"";
if(!$key){send_err($sock,400,"还没填 DeepSeek key");return;}
my $base=$ENV{XIANG_BOX_AI_DEEPSEEK_BASE}||"https://api.deepseek.com";
# 复用 POST 通道不合适，余额是 GET：用 curl 或简单实现
my $curl=remote_curl_path();
if(!$curl){send_err($sock,502,"服务器没有 curl，查不了余额");return;}
my $out="";
if(open my $fh,"-|",$curl,"-sS","--max-time","30",
"-H","Authorization: Bearer $key","--","$base/user/balance"){
local $/;$out=<$fh>;close $fh;}
my $data=defined $out?json_decode($out):undef;
if(ref($data) ne "HASH"){send_err($sock,502,"余额查询失败");return;}
send_json($sock,200,"{\"ok\":true,\"balance\":".json_encode($data)."}");}


# ---------- 状态监控（Uptime-Kuma 式，固定名单防 SSRF） ----------
# 监控名单可配置：XIANG_BOX_STATUS_TARGETS="名称|https://example.com;名称2|https://example.org"
# 不配置时只监控本服务器（本地判活，不绕外网）。
my @STATUS_TARGETS=({id=>"self",name=>"本服务器",url=>""});
if(my $cfg=$ENV{XIANG_BOX_STATUS_TARGETS}){
  my @t;my $i=0;
  for my $item(split(/;/,$cfg)){
    my($name,$url)=split(/\|/,$item,2);
    next unless defined $url&&$url=~m{\Ahttps?://[^\s/]+};
    $i++;
    $name="站点".$i unless defined $name&&length $name;
    push @t,{id=>"site".$i,name=>$name,url=>$url};
  }
  @STATUS_TARGETS=(@t,{id=>"self",name=>"本服务器",url=>""}) if @t;
}
sub status_check_one{my($t)=@_;my $start=time();
# 本机健康直接判活，不绕外网
if($t->{id} eq "self"){return {id=>$t->{id},name=>$t->{name},ok=>1,ms=>0,code=>200,checked=>$start};}
my $curl=remote_curl_path();
if(!$curl){return {id=>$t->{id},name=>$t->{name},ok=>0,ms=>0,code=>0,checked=>$start,error=>"服务器没有 curl"};}
my $out="";
if(open my $fh,"-|",$curl,"-s","-o","/dev/null","-w","%{http_code} %{time_total}",
       "--max-time","8","--connect-timeout","5","-A","xiangbox-status-check",$t->{url}){
  local $/;$out=<$fh>;close $fh;}
my($code,$secs)=($out||"")=~/\A(\d{3})\s+([0-9.]+)/;
$code=int($code||0);
return {id=>$t->{id},name=>$t->{name},ok=>($code>=200&&$code<400)?1:0,
        ms=>int(($secs||0)*1000),code=>$code,checked=>$start};}
sub status_run{my @results=map{status_check_one($_)}@STATUS_TARGETS;
with_lock(sub{my $m=feat_load();my $now=time();
for my $r(@results){push @{$m->{status}},{id=>$r->{id},ok=>$r->{ok},ms=>$r->{ms},checked=>$r->{checked}};}
$m->{status}=[grep{$now-int($_->{checked}||0)<86400}@{$m->{status}}];
while(@{$m->{status}}>600){shift @{$m->{status}};}
feat_save($m);});
return \@results;}
sub api_status{my($sock,$headers,$force)=@_;
# 读状态不强制登录（首页卡片要显示）；强制刷新要登录防滥用
if($force){return unless feat_auth_or_open($sock,$headers,undef);}
my $hist=with_lock(sub{my $m=feat_load();my $now=time();
return [grep{$now-int($_->{checked}||0)<86400}@{$m->{status}}];});
my $last=@$hist?$hist->[-1]{checked}:0;
my $results;
if($force||time()-$last>300){$results=status_run();
  $hist=with_lock(sub{my $m=feat_load();return $m->{status};});}
else{my %latest;for my $h(@$hist){$latest{$h->{id}}=$h;}
  $results=[map{my $h=$latest{$_->{id}}||{};
    {id=>$_->{id},name=>$_->{name},ok=>int($h->{ok}||0),ms=>int($h->{ms}||0),
     code=>0,checked=>int($h->{checked}||0)}}@STATUS_TARGETS];}
send_json($sock,200,"{\"ok\":true,\"targets\":".json_encode($results).
  ",\"history\":".json_encode($hist)."}");}

# ---------- 密码库（Vaultwarden 式，服务器只存密文） ----------
my $VAULT_FILE="$DATA/vault.json";
sub api_vault_get{my($sock,$headers)=@_;
return unless drive_require_auth($sock,$headers,"",undef);
my $raw=slurp($VAULT_FILE);
if(!defined $raw||!length($raw)){send_json($sock,200,"{\"ok\":true,\"exists\":false}");return;}
my $v=json_decode($raw);
if(ref($v) ne "HASH"||!defined $v->{blob}){send_json($sock,200,"{\"ok\":true,\"exists\":false}");return;}
send_json($sock,200,"{\"ok\":true,\"exists\":true,\"blob\":".json_str($v->{blob}).
  ",\"updated\":".int($v->{updated}||0)."}");}
sub api_vault_put{my($sock,$headers,$body)=@_;my $d=send_body_json($body)||{};
return unless drive_require_auth($sock,$headers,"",$d->{token});
my $blob=$d->{blob};
if(!defined $blob||ref($blob)||$blob!~/\A[A-Za-z0-9+\/=]{16,200000}\z/){
  send_err($sock,400,"密码库数据不正确或太大");return;}
with_lock(sub{write_atomic($VAULT_FILE,
  json_encode({blob=>$blob,updated=>time()}),0600);});
send_json($sock,200,"{\"ok\":true}");}

sub api_health{my($sock)=@_;
send_json($sock,200,"{\"ok\":true,\"time\":".time().",\"version\":\"20261220j\"}");
my $mark="$DATA/.status-check";my $mt=(stat($mark))[9]||0;
if(time()-$mt>1800){write_atomic($mark,"".time(),0600);
  my $pid=fork();if(defined $pid&&$pid==0){close $sock;eval{status_run()};exit 0;}}}

# ---------- 静态页面（白名单文件，其余一律 404） ----------
my %STATIC=("/"=>["index.html","text/html; charset=utf-8"],"/send"=>["index.html","text/html; charset=utf-8"],"/index.html"=>["index.html","text/html; charset=utf-8"],"/send.css"=>["send.css","text/css; charset=utf-8"],"/send.js"=>["send.js","application/javascript; charset=utf-8"],"/features.js"=>["features.js","application/javascript; charset=utf-8"],"/features.css"=>["features.css","text/css; charset=utf-8"],"/app.css"=>["app.css","text/css; charset=utf-8"],"/app.js"=>["app.js","application/javascript; charset=utf-8"],"/extras.js"=>["extras.js","application/javascript; charset=utf-8"],"/extras.css"=>["extras.css","text/css; charset=utf-8"],"/pdf-lib.min.js"=>["pdf-lib.min.js","application/javascript; charset=utf-8"],"/framework7-bundle.min.css"=>["framework7-bundle.min.css","text/css; charset=utf-8"],"/framework7-bundle.min.js"=>["framework7-bundle.min.js","application/javascript; charset=utf-8"],"/manifest.webmanifest"=>["manifest.webmanifest","application/manifest+json; charset=utf-8"],"/sw.js"=>["sw.js","application/javascript; charset=utf-8"],"/icon-192.png"=>["icon-192.png","image/png"],"/icon-512.png"=>["icon-512.png","image/png"]);
sub serve_static{my($sock,$method,$path)=@_;my $entry=$STATIC{$path};
if(!$entry){send_resp($sock,404,"text/plain; charset=utf-8","404",undef,$method eq "HEAD");return;}
my $data=slurp("$ROOT/".$entry->[0]);
if(!defined $data){send_resp($sock,404,"text/plain; charset=utf-8","404",undef,$method eq "HEAD");return;}
if($entry->[0] eq "index.html"||$entry->[0] eq "manifest.webmanifest"){
  my %ph=("__APP_NAME__"=>$APP_NAME,"__OWNER_NAME__"=>$OWNER_NAME,
          "__EXT_LINK_URL__"=>$EXT_LINK_URL,"__EXT_LINK_LABEL__"=>$EXT_LINK_LABEL);
  $data=~s/(__APP_NAME__|__OWNER_NAME__|__EXT_LINK_URL__|__EXT_LINK_LABEL__)/$ph{$1}/ge;
}
send_resp($sock,200,$entry->[1],$data,["Cache-Control: no-cache","X-Content-Type-Options: nosniff","Referrer-Policy: no-referrer"],$method eq "HEAD");}
sub handle_client{my($sock)=@_;binmode $sock;$sock->autoflush(1);eval{$sock->setsockopt(IPPROTO_TCP,TCP_NODELAY,1);};
my $ip=$sock->peerhost()||"unknown";
my $buf="";my $head_end=-1;my $sep_len=4;
while($head_end<0){my $chunk="";my $n=sysread($sock,$chunk,8192);return if !defined $n||$n==0;$buf.=$chunk;if(length($buf)>16384){send_err($sock,413,"请求头过大");return;}$head_end=index($buf,"\r\n\r\n");if($head_end<0){my $alt=index($buf,"\n\n");if($alt>=0){$head_end=$alt;$sep_len=2;}}}
my $head=substr($buf,0,$head_end);my $body=substr($buf,$head_end+$sep_len);
my @lines=split(/\r\n|\n/,$head);my $req=shift @lines||"";
my($method,$uri)=$req=~/\A([A-Z]+)\s+(\S+)\s+HTTP\//;if(!$method){send_resp($sock,400,"text/plain; charset=utf-8","400");return;}
my %headers;for my $line(@lines){if($line=~/\A([^:]+):\s*(.*)\z/){my($k,$v)=(lc($1),$2);$k=~s/-/_/g;$v=~s/\s+\z//;if(exists $headers{$k}){$headers{$k}.="; ".$v;}else{$headers{$k}=$v;}}}
my($raw_path,$query)=split(/\?/,$uri,2);$query="" unless defined $query;my $path=url_decode($raw_path);$path="/" if $path eq "";
my $cl=$headers{content_length}||0;$cl=0 unless $cl=~/\A\d+\z/;
my $is_relay_upload=($method eq "POST"&&$path eq "/api/send/relay");
my $is_relay_chunk=($method eq "POST"&&($path eq "/api/send/relay-chunk"||$path eq "/api/drive/upload-chunk"));
my $limit=$is_relay_upload?$MAX_SEND_FILE:($is_relay_chunk?$RELAY_CHUNK:(($method eq "POST"&&$path=~/\A\/api\/(?:send|drive|remote|tool|clip|homework|game|ai|vault|status)\//)?262144:8192));
if($cl>$limit){send_err($sock,413,$is_relay_upload?"文件超过 10GB，传不了这么大的文件":"请求内容过大");return;}
if(($headers{expect}||"")=~/100-continue/i){print $sock "HTTP/1.1 100 Continue\r\n\r\n";}
if($is_relay_upload){alarm(21600);api_send_relay_upload($sock,$query,substr($body,0,$cl),$cl);return;}
if($is_relay_chunk){while(length($body)<$cl){my $chunk="";my $want=$cl-length($body);$want=262144 if $want>262144;my $n=sysread($sock,$chunk,$want);last if !defined $n||$n==0;$body.=$chunk;}if($path eq "/api/drive/upload-chunk"){api_drive_upload_chunk($sock,\%headers,$query,substr($body,0,$cl),$cl);}else{api_send_relay_chunk($sock,$query,substr($body,0,$cl),$cl);}return;}
while(length($body)<$cl){my $chunk="";my $want=$cl-length($body);$want=65536 if $want>65536;my $n=sysread($sock,$chunk,$want);last if !defined $n||$n==0;$body.=$chunk;}
$body=substr($body,0,$cl);
if($method eq "POST"&&$path eq "/api/send/auto-join"){api_send_auto_join($sock,$ip,$body);}
elsif($method eq "POST"&&$path eq "/api/send/inbox-text"){api_send_inbox_text($sock,$body);}
elsif($method eq "POST"&&$path eq "/api/send/inbox-text-ack"){api_send_inbox_text_ack($sock,$body);}
elsif($method eq "GET"&&$path eq "/api/drive/status"){api_drive_status($sock,\%headers,$query);}
elsif($method eq "POST"&&$path eq "/api/drive/setup"){api_drive_setup($sock,$ip,$body);}
elsif($method eq "POST"&&$path eq "/api/drive/login"){api_drive_login($sock,$ip,$body);}
elsif($method eq "POST"&&$path eq "/api/drive/logout"){api_drive_logout($sock,\%headers,$body);}
elsif($method eq "POST"&&$path eq "/api/drive/change-password"){api_drive_change_password($sock,\%headers,$body);}
elsif($method eq "GET"&&$path eq "/api/health"){api_health($sock);}
elsif($method eq "GET"&&$path eq "/api/drive/list"){api_drive_list($sock,\%headers);}
elsif($method eq "POST"&&$path eq "/api/drive/folder-create"){api_drive_folder_create($sock,\%headers,$body);}
elsif($method eq "POST"&&$path eq "/api/drive/folder-rename"){api_drive_folder_rename($sock,\%headers,$body);}
elsif($method eq "POST"&&$path eq "/api/drive/folder-delete"){api_drive_folder_delete($sock,\%headers,$body);}
elsif($method eq "POST"&&$path eq "/api/drive/move"){api_drive_move($sock,\%headers,$body);}
elsif($method eq "GET"&&$path eq "/api/drive/zip"){api_drive_zip($sock,\%headers,$query);}
elsif($method eq "GET"&&$path eq "/api/drive/thumb"){api_drive_thumb($sock,\%headers,$query);}
elsif($method eq "POST"&&$path eq "/api/drive/upload-start"){api_drive_upload_start($sock,\%headers,$body);}
elsif($method eq "POST"&&$path eq "/api/drive/delete"){api_drive_delete($sock,\%headers,$body);}
elsif($method eq "POST"&&$path eq "/api/drive/rename"){api_drive_rename($sock,\%headers,$body);}
elsif($method eq "POST"&&$path eq "/api/drive/share"){api_drive_share($sock,\%headers,$body);}
elsif($method eq "POST"&&$path eq "/api/drive/unshare"){api_drive_unshare($sock,\%headers,$body);}
elsif($method eq "GET"&&$path eq "/api/drive/download"){api_drive_download($sock,\%headers,$query,0);}
elsif($method eq "GET"&&$path eq "/api/drive/preview"){api_drive_download($sock,\%headers,$query,1);}
elsif($method eq "GET"&&$path eq "/api/drive/share-download"){api_drive_share_download($sock,\%headers,$query);}
elsif($method eq "GET"&&$path=~/\A\/share\/([0-9a-f]{32})\z/){api_drive_share_page($sock,$1);}
elsif($method eq "POST"&&$path eq "/api/send/leave"){api_send_leave($sock,$body);}
elsif($method eq "POST"&&$path eq "/api/send/signal"){api_send_signal($sock,$body);}
elsif($method eq "POST"&&$path eq "/api/send/poll"){api_send_poll($sock,$body);}
elsif($method eq "POST"&&$path eq "/api/send/relay-ticket"){api_send_relay_ticket($sock,$body);}
elsif($method eq "POST"&&$path eq "/api/send/relay-check"){api_send_relay_check($sock,$body);}
elsif($method eq "POST"&&$path eq "/api/send/relay-start"){api_send_relay_start($sock,$body);}
elsif($method eq "POST"&&$path eq "/api/send/relay-status"){api_send_relay_status($sock,$body);}
elsif($method eq "POST"&&$path eq "/api/send/relay-fetch"){api_send_relay_fetch($sock,$body);}
elsif($method eq "POST"&&$path eq "/api/send/relay-done"){api_send_relay_done($sock,$body);}
elsif($method eq "POST"&&$path eq "/api/send/relay-abort"){api_send_relay_abort($sock,$body);}
elsif($method eq "GET"&&$path eq "/api/send/relay-download"){alarm(21600);api_send_relay_download($sock,$query);}
elsif($method eq "POST"&&$path eq "/api/remote/start"){api_remote_start($sock,\%headers,$body);}
elsif($method eq "GET"&&$path eq "/api/remote/list"){api_remote_list($sock,\%headers);}
elsif($method eq "POST"&&$path eq "/api/remote/cancel"){api_remote_cancel($sock,\%headers,$body);}
elsif($method eq "POST"&&$path eq "/api/tool/text-create"){api_tool_text_create($sock,\%headers,$body);}
elsif($method eq "POST"&&$path eq "/api/tool/text-read"){api_tool_text_read($sock,$ip,$body);}
elsif($method eq "GET"&&$path=~/\A\/t\/([0-9a-f]{32})\z/){api_tool_text_page($sock,$1);}
elsif($method eq "POST"&&$path eq "/api/tool/link-create"){api_tool_link_create($sock,\%headers,$body);}
elsif($method eq "GET"&&$path eq "/api/tool/link-list"){api_tool_link_list($sock,\%headers);}
elsif($method eq "POST"&&$path eq "/api/tool/link-delete"){api_tool_link_delete($sock,\%headers,$body);}
elsif($method eq "GET"&&$path=~/\A\/s\/([A-Za-z0-9]{6})\z/){api_tool_link_go($sock,$1);}
elsif($method eq "GET"&&$path eq "/api/clip/list"){api_clip_list($sock,\%headers);}
elsif($method eq "POST"&&$path eq "/api/clip/add"){api_clip_add($sock,\%headers,$body);}
elsif($method eq "POST"&&$path eq "/api/clip/delete"){api_clip_delete($sock,\%headers,$body);}
elsif($method eq "GET"&&$path eq "/api/homework/list"){api_homework_list($sock,\%headers);}
elsif($method eq "POST"&&$path eq "/api/homework/save"){api_homework_save($sock,\%headers,$body);}
elsif($method eq "POST"&&$path eq "/api/homework/delete"){api_homework_delete($sock,\%headers,$body);}
elsif($method eq "POST"&&$path eq "/api/game/create"){api_game_create($sock,$ip,$body);}
elsif($method eq "POST"&&$path eq "/api/game/join"){api_game_join($sock,$body);}
elsif($method eq "GET"&&$path eq "/api/game/state"){api_game_state($sock,$query);}
elsif($method eq "POST"&&$path eq "/api/game/action"){api_game_action($sock,$body);}
elsif($method eq "GET"&&$path=~/\A\/game\/[a-z0-9]{6}\z/){serve_static($sock,$method,"/");}
elsif($method eq "GET"&&$path eq "/api/status"){api_status($sock,\%headers,0);}
elsif($method eq "POST"&&$path eq "/api/status/check"){api_status($sock,\%headers,1);}
elsif($method eq "GET"&&$path eq "/api/vault"){api_vault_get($sock,\%headers);}
elsif($method eq "POST"&&$path eq "/api/vault"){api_vault_put($sock,\%headers,$body);}
elsif($method eq "GET"&&$path eq "/api/ai/status"){api_ai_status($sock,\%headers);}
elsif($method eq "POST"&&$path eq "/api/ai/key"){api_ai_key_set($sock,\%headers,$body);}
elsif($method eq "POST"&&$path eq "/api/ai/chat"){api_ai_chat($sock,$ip,\%headers,$body);}
elsif($method eq "GET"&&$path eq "/api/ai/balance"){api_ai_balance($sock,\%headers);}
elsif($path=~/\A\/api\//){send_err($sock,404,"接口不存在");}
elsif($method eq "GET"||$method eq "HEAD"){serve_static($sock,$method,$path);}
else{send_resp($sock,405,"text/plain; charset=utf-8","405");}}
ensure_dirs();send_cleanup(1);
my $server=IO::Socket::INET->new(LocalPort=>$PORT,Type=>SOCK_STREAM,Reuse=>1,Listen=>64) or die "listen $PORT: $!";
print "listening $PORT\n";
$SIG{CHLD}="IGNORE";$SIG{PIPE}="IGNORE";
while(my $client=$server->accept()){my $pid=fork();
if(!defined $pid){eval{handle_client($client)};close $client;next;}
if($pid==0){close $server;local $SIG{ALRM}=sub{die "timeout\n"};alarm(120);eval{handle_client($client)};alarm(0);close $client;exit(0);}
close $client;}
