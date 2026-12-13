# The generator that drew the orbit concept frame. Reference only: it uses hex colours, fixed rings and ⠋ on tasks, which docs/research/orbit.md replaces.
import math, html
COLS, ROWS = 130, 22
CW, CH = 8.4, 22.0
BG='#0f1217'
def mix(h,a):
    r,g,b=[int(h[i:i+2],16) for i in (1,3,5)]
    R,G,B=[int(BG[i:i+2],16) for i in (1,3,5)]
    return '#%02x%02x%02x'%tuple(round(x*a+y*(1-a)) for x,y in ((r,R),(g,G),(b,B)))
TXT='#d6dae1'; WH='#f2f4f7'; GR='#8a93a2'; DK='#3a414d'; AM='#f5b941'; RD='#ff7b72'
ST={'plan':'#a78bfa','spec':'#60a5fa','build':'#2dd4bf','review':'#e879f9','merge':'#86efac'}
grid=[[[' ',TXT,False,None] for _ in range(COLS)] for _ in range(ROWS)]
def put(r,c,s,col=TXT,b=False,bg=None):
    for i,ch in enumerate(s):
        if 0<=c+i<COLS: grid[r][c+i]=[ch,col,b,bg]
SPLIT=65  # divider column
# header
put(0,1,'ratchet',WH,True); put(0,10,'planning','#a78bfa')
put(0,SPLIT,'│',DK)
put(0,SPLIT+3,'Chat',WH,True); put(0,SPLIT+9,'Inbox',GR); put(0,SPLIT+15,'(2)',RD)
put(0,COLS-7,'?',WH); put(0,COLS-6,' keys',GR)
for r in range(1,ROWS): put(r,SPLIT,'│',DK)
put(1,SPLIT+2,'Factory',GR); put(1,SPLIT+11,'Dashboard',WH,True)
put(1,COLS-14,'o',WH,True); put(1,COLS-13,' orbit/list',GR)
# chat (left)
put(2,0,'  › ',GR,False,'#090b0e'); put(2,4,'Build the TUI shell for Ratchet'.ljust(SPLIT-5),WH,False,'#090b0e')
put(4,1,'Split into 7 tasks. T1 has merged. T3\'s review',WH)
put(5,1,'is ready for you.',WH)
put(7,1,'T6 is blocked until T4 lands the schema.',WH)
rule=' '+'─'*(SPLIT-34)
put(20,0,rule,'#a78bfa'); put(20,len(rule)+1,'claude (opus) · 1.2M tokens','#8a93a2'); put(20,len(rule)+29,'──','#a78bfa')
put(21,1,'T',BG,False,TXT); put(21,2,'ell the orchestrator what to build',GR)
# orbit geometry (pixels inside the grid)
top=2*CH; h=18*CH
cy=top+h/2
cxcol=SPLIT+27
cx=cxcol*CW+CW/2
radii={'plan':50,'spec':84,'build':118,'review':152,'merge':186}
dots={}  # (row,col)->{bit:color}
BITS=[(0,0,0x01),(0,1,0x02),(0,2,0x04),(1,0,0x08),(1,1,0x10),(1,2,0x20),(0,3,0x40),(1,3,0x80)]
def plot(x,y,col):
    c=int(x//CW); r=int(y//CH)
    if not(2<=r<20 and SPLIT<c<COLS): return
    dx=int((x-c*CW)//(CW/2)); dy=int((y-r*CH)//(CH/4))
    dx=min(dx,1); dy=min(dy,3)
    for a,b,bit in BITS:
        if a==dx and b==dy:
            d=dots.setdefault((r,c),[0,col]); d[0]|=bit; d[1]=col
def arc(R,a0,a1,col,step=0.4):
    a=a0
    while a<=a1:
        t=math.radians(a); plot(cx+R*math.cos(t), cy-R*math.sin(t), col); a+=step
for s,R in radii.items(): arc(R,0,360,mix(ST[s],0.38))
# tasks: (id, stage, angle, kind)
tasks=[('T7','spec',245,'work'),('T4','build',338,'work'),('T5','build',28,'work'),('T6','build',196,'blocked'),
       ('T3','review',302,'needs'),('T2','review',150,'work')]
# comet tails behind working tasks (orbit runs anticlockwise, tail trails clockwise)
for tid,s,a,k in tasks:
    if k=='work':
        for i,(span,al) in enumerate([(10,1.0),(20,0.75),(32,0.5)]):
            arc(radii[s],a-span,a-(0 if i==0 else [10,20][i-1]),mix(ST[s],al),0.3)
# departing T1: spiral trail out past merge ring
for i in range(0,80):
    t=i/80; R=186+t*95; ang=math.radians(60-t*40)
    plot(cx+R*math.cos(ang), cy-R*math.sin(ang), mix('#8a93a2',0.25+0.35*t))
for (r,c),(m,col) in dots.items():
    grid[r][c]=[chr(0x2800+m),col,False,None]
def label(px,py,segs,pad=1):
    r=int(py//CH); c=int(px//CW)
    n=sum(len(t) for t,_,_ in segs); c0=c-n//2
    for i in range(c0-pad,c0+n+pad): grid[r][i]=[' ',TXT,False,None]
    for t,col,b in segs: put(r,c0,t,col,b); c0+=len(t)
for s,R in radii.items():
    label(cx,cy-R,[(s,ST[s],False)])
for tid,s,a,k in tasks:
    t=math.radians(a); x=cx+radii[s]*math.cos(t); y=cy-radii[s]*math.sin(t)
    if k=='work': segs=[('⠋ ',ST[s],False),(tid,WH,True)]
    elif k=='blocked': segs=[('■ ',RD,False),(tid,RD,True)]
    else: segs=[('◆ ',AM,False),(tid,AM,True)]
    label(x,y,segs)
# T1 at end of trail
ang=math.radians(20); R=186+95
label(cx+R*math.cos(ang)+3*CW, cy-R*math.sin(ang),[('✓ ',GR,False),('T1',GR,False)])
# centre
label(cx,cy,[('◉',WH,True)],pad=2)
label(cx,cy+CH,[('opus',GR,False)],pad=1)
# pane footer
put(20,SPLIT+2,'⠋ 4 working',ST['build']); put(20,SPLIT+16,'◆ 1 needs you',AM); put(20,SPLIT+32,'■ 1 blocked',RD); put(20,SPLIT+46,'✓ 1 left orbit',GR)
put(21,SPLIT+2,'spins anticlockwise · a task moves out a ring per stage',DK if False else '#5b6370')
# emit
out=[]
for row in grid:
    spans=[];cur=None;buf=''
    for ch,col,b,bg in row:
        k=(col,b,bg)
        if k!=cur:
            if buf: spans.append((cur,buf))
            cur=k;buf=''
        buf+=ch
    spans.append((cur,buf))
    s=''
    for (col,b,bg),t in spans:
        st='color: '+col+(('; font-weight: 700') if b else '')+(('; background: '+bg) if bg else '')
        s+='<span style="%s">%s</span>'%(st,html.escape(t,quote=False))
    out.append('<div style="height: 22px; white-space: pre">'+s+'</div>')
print('\n'.join(''.join(c[0] for c in row) for row in grid))
open('rows.html','w').write('\n'.join(out))
