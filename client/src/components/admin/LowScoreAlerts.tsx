import { useQuery } from '@tanstack/react-query';
import { Card, CardHeader, CardTitle, CardContent } from '@/components/ui/card';

type Alert = { id: number; barber: string; client: string; branch: string; raw: string; at: string };

export function LowScoreAlerts({ userId }: { userId: string }) {
  const { data, isError } = useQuery<Alert[]>({
    queryKey: ['/api/admin/whatsapp/low-scores', userId],
    enabled: !!userId,
    gcTime: 0,
    queryFn: async () => {
      const response = await fetch('/api/admin/whatsapp/low-scores', { cache: 'no-store' });
      if (!response.ok) throw new Error('Не удалось загрузить оценки');
      return response.json();
    },
  });
  if (isError)
    return <p className="text-sm text-muted-foreground">Не удалось загрузить низкие оценки WhatsApp.</p>;
  if (!data?.length) return null;
  return (
    <Card>
      <CardHeader className="pb-2">
        <CardTitle className="text-lg">Низкие оценки в WhatsApp</CardTitle>
      </CardHeader>
      <CardContent>
        <ul className="divide-y max-h-80 overflow-y-auto">
          {data.map((item) => (
            <li key={item.id} className="py-3 text-sm break-words">
              <p className="font-medium">
                {item.barber} · {item.branch || 'Филиал не указан'}
              </p>
              <p className="text-xs text-muted-foreground">
                {item.client || 'Клиент'} ·{' '}
                {new Date(item.at).toLocaleString('ru-RU', { timeZone: 'Asia/Almaty' })}
              </p>
              <p className="mt-1 whitespace-pre-wrap [overflow-wrap:anywhere]">{item.raw}</p>
            </li>
          ))}
        </ul>
      </CardContent>
    </Card>
  );
}
