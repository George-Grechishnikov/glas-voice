// Convert simple spoken cardinals only when followed by a supported unit.
const words=new Map<string,number>([['ноль',0],['одна',1],['две',2],['тысяча',1000],['тысячи',1000],['тысяч',1000]])
for(const [start,step,list] of [
 [1,1,'один два три четыре пять шесть семь восемь девять десять одиннадцать двенадцать тринадцать четырнадцать пятнадцать шестнадцать семнадцать восемнадцать девятнадцать'],
 [20,10,'двадцать тридцать сорок пятьдесят шестьдесят семьдесят восемьдесят девяносто'],
 [100,100,'сто двести триста четыреста пятьсот шестьсот семьсот восемьсот девятьсот']
] as const)list.split(' ').forEach((word,i)=>words.set(word,start+i*step))
const pattern=new RegExp('(?<![а-яё0-9])(?:('+[...words.keys()].join('|')+')\\s+)+(?=(?:тонн[а-я]*|руб[а-я]*|₽)(?![а-я]))','gu')
export function spokenUnits(text:string){
 return text.replace(pattern,phrase=>{
  let total=0,part=0,last=1000
  for(const w of phrase.trim().split(/\s+/)){
   const value=words.get(w)!
   if(value===1000){
    if(total||!part)return phrase
    total=part*1000;part=0;last=1000
   }else{
    if(value>=last||last<20||(last<100&&value>=10)||(last<1000&&value>=100))return phrase
    part+=value;last=value
   }
  }
  return (total+part)+' '
 })
}
